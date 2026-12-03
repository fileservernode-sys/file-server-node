import { buildApp } from './app.js';
import { config } from './config/env.js';
import { validateEnvironment } from './config/env_validator.js';
import { disconnectDatabase } from './config/database.js';
import { runStartupMigrations } from './services/db_migrator.js';
import { defaultGatewayService } from './gateway/gateway_service.js';
import { defaultCameraSignalingService } from './services/camera_signaling_service.js';
import { appLogger } from './observability/logger.js';

async function startServer() {
  try {
    // 0. Perform startup environment & configuration validation
    const envValidation = validateEnvironment();
    if (!envValidation.valid) {
      console.error('Fatal configuration errors detected:', envValidation.errors);
      process.exit(1);
    }

    const app = await buildApp();

    // Execute runtime safe Prisma migrations on startup
    await runStartupMigrations(app.log);

    // Ensure default GatewayNode is registered in MySQL
    try {
      const { prisma } = await import('./config/database.js');
      await prisma.gatewayNode.upsert({
        where: { hostname: config.REMOTENODE_GATEWAY_DOMAIN },
        update: { status: 'ACTIVE', lastHeartbeatAt: new Date() },
        create: {
          hostname: config.REMOTENODE_GATEWAY_DOMAIN,
          region: 'eu-west',
          status: 'ACTIVE',
          lastHeartbeatAt: new Date()
        }
      });
      app.log.info(`🌐 Active gateway node initialized: ${config.REMOTENODE_GATEWAY_DOMAIN}`);
    } catch (err: any) {
      app.log.warn({ err: err?.message }, 'Gateway node startup registration deferred');
    }

    // Initialize/verify authoritative Plan Catalog in MySQL
    try {
      const { PlanService } = await import('./services/billing/plan_service.js');
      await PlanService.seedInitialCatalog(app.log);
    } catch (err: any) {
      app.log.warn({ err: err?.message }, 'Plan catalog startup initialization deferred');
    }

    const address = await app.listen({
      port: config.PORT,
      host: config.HOST
    });

    // Attach Gateway WebSocket Transport Server to main HTTP server
    defaultGatewayService.attachToHttpServer(app.server);

    // Attach isolated Camera WebRTC Signaling WebSocket channel (/ws/camera-signaling)
    defaultCameraSignalingService.attachToHttpServer(app.server);

    // Start background notification delivery worker and retention worker
    const { defaultDeliveryWorker, defaultRetentionWorker } = await import('./notifications/index.js');
    if (config.NOTIFICATION_WORKER_ENABLED) {
      defaultDeliveryWorker.start();
      defaultRetentionWorker.start();
      app.log.info(`🔔 Background Notification Delivery Worker (${defaultDeliveryWorker.getWorkerId()}) & Retention Worker initialized.`);
    }

    // Start background Error Retention & Cleanup Worker (Phase 12.8)
    const { defaultErrorRetentionWorker } = await import('./observability/error_retention_worker.js');
    if (config.ERROR_CLEANUP_ENABLED) {
      defaultErrorRetentionWorker.start();
      app.log.info('🛡️ Background Observability Error Retention Worker initialized.');
    }

    // Start background Email Tracking Retention Worker (Phase 13.13)
    const { defaultEmailRetentionWorker } = await import('./services/email_retention_worker.js');
    if (config.EMAIL_TRACKING_RETENTION_ENABLED) {
      defaultEmailRetentionWorker.start();
      app.log.info('✉️ Background Email Tracking Retention Worker initialized.');
    }

    // Start background Invoice Notification Outbox Worker (Phase 8.4 Batch E.4)
    const { invoiceNotificationOutboxWorker } = await import('./services/billing/invoice_notification_outbox_worker.js');
    if (config.INVOICE_OUTBOX_WORKER_ENABLED && config.INVOICE_NOTIFICATION_DISPATCH_MODE === 'OUTBOX_WORKER') {
      invoiceNotificationOutboxWorker.start();
      app.log.info('🧾 Background Invoice Notification Outbox Worker initialized.');
    }

    const { emailWebhookReconciliationWorker } = await import('./services/billing/email_webhook_reconciliation_worker.js');
    if (config.EMAIL_WEBHOOK_RECONCILIATION_WORKER_ENABLED) {
      emailWebhookReconciliationWorker.start();
      app.log.info('🔄 Background Email Webhook Reconciliation Worker initialized.');
    }

    // Start background Camera Lifecycle Reconciliation Worker (Phase 20.4.1)
    const { defaultCameraReconciliationWorker } = await import('./services/camera_reconciliation_worker.js');
    if (config.CAMERA_RECONCILIATION_ENABLED) {
      defaultCameraReconciliationWorker.start();
      app.log.info(`📷 Background Camera Lifecycle Reconciliation Worker (${defaultCameraReconciliationWorker.getWorkerId()}) initialized.`);
    }

    // Start bounded Recording Upload Orphan Recovery Worker when cloud recording storage is enabled (Phase 24.4)
    const { defaultRecordingUploadReconciliationWorker } = await import('./services/recording_orphan_recovery_service.js');
    if (config.RECORDING_STORAGE_ENABLED) {
      defaultRecordingUploadReconciliationWorker.start();
      app.log.info('🎞️ Background Recording Upload Orphan Reconciliation Worker initialized.');
    }

    app.log.info(`🚀 Control Plane Backend & Gateway running at ${address}`);
    app.log.info(`📊 Health probes available at ${address}/health and ${address}/api/v1/health`);

    // Graceful Shutdown Logic
    const shutdown = async (signal: string) => {
      app.log.info(`Received ${signal}. Starting graceful shutdown...`);

      // Bounded shutdown timer: force exit if cleanup exceeds 15 seconds
      const forceExitTimer = setTimeout(() => {
        app.log.error(
          {
            cameraReconciliationActive: defaultCameraReconciliationWorker.isExecuting()
          },
          'Graceful shutdown timeout exceeded (15s). Force-exiting process without disconnecting active database mid-cycle.'
        );
        process.exit(1);
      }, 15000);
      forceExitTimer.unref();

      try {
        if (config.NOTIFICATION_WORKER_ENABLED) {
          await defaultDeliveryWorker.stop();
          defaultRetentionWorker.stop();
          app.log.info('Notification background workers stopped.');
        }

        if (config.ERROR_CLEANUP_ENABLED) {
          await defaultErrorRetentionWorker.stop();
          app.log.info('Observability error retention worker stopped.');
        }

        if (config.EMAIL_TRACKING_RETENTION_ENABLED) {
          await defaultEmailRetentionWorker.stop();
          app.log.info('Email tracking retention worker stopped.');
        }

        if (config.INVOICE_OUTBOX_WORKER_ENABLED && config.INVOICE_NOTIFICATION_DISPATCH_MODE === 'OUTBOX_WORKER') {
          await invoiceNotificationOutboxWorker.stop();
          app.log.info('Invoice notification outbox worker stopped.');
        }

        if (config.EMAIL_WEBHOOK_RECONCILIATION_WORKER_ENABLED) {
          const { emailWebhookReconciliationWorker } = await import('./services/billing/email_webhook_reconciliation_worker.js');
          await emailWebhookReconciliationWorker.stop();
          app.log.info('Email webhook reconciliation worker stopped.');
        }

        await defaultCameraReconciliationWorker.stop();
        if (defaultCameraReconciliationWorker.isExecuting()) {
          throw new Error('Camera lifecycle reconciliation worker still has an active cycle after stop().');
        }
        app.log.info('Camera lifecycle reconciliation worker stopped.');

        await defaultRecordingUploadReconciliationWorker.stop();
        app.log.info('Recording upload orphan reconciliation worker stopped.');

        // 1. Close Camera Signaling & Storage Gateway WebSocket Servers
        await defaultCameraSignalingService.stop();
        app.log.info('Camera signaling WebSocket server stopped.');

        await defaultGatewayService.stop();
        app.log.info('Gateway WebSocket relay stopped.');

        // 2. Close HTTP Server
        await app.close();
        app.log.info('HTTP server closed.');

        // 3. Disconnect Database Pool (only after all DB workers, including camera reconciliation, are stopped)
        if (defaultCameraReconciliationWorker.isExecuting()) {
          throw new Error('Refusing to disconnect Prisma while camera reconciliation cycle is still active.');
        }
        await disconnectDatabase();
        app.log.info('Database client disconnected.');

        clearTimeout(forceExitTimer);
        appLogger.info('Graceful shutdown completed successfully', { operation: 'SHUTDOWN', event: signal });
        process.exit(0);
      } catch (err) {
        clearTimeout(forceExitTimer);
        app.log.error({ err }, 'Error during graceful shutdown');
        process.exit(1);
      }
    };

    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));

  } catch (err) {
    console.error('Fatal server startup failure:', err);
    process.exit(1);
  }
}

startServer();
