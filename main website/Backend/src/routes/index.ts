import { FastifyInstance } from 'fastify';
import { healthRoutes } from './health.js';
import { readyRoutes } from './ready.js';
import { authRoutes } from './auth.js';
import { deviceRoutes } from './device.js';
import { serverRoutes } from './server.js';
import { gatewayRoutes } from './gateway.js';
import { connectionRoutes } from './connection.js';
import { endpointRoutes } from './endpoint.js';
import { fileManagerRoutes } from './file-manager.js';
import { planRoutes } from './plan.js';
import { billingRoutes } from './billing.js';
import { activityRoutes } from './activity.js';
import { storefrontRoutes } from './storefront.js';
import { contactRoutes } from './contact.js';
import { adminAuthRoutes } from './admin/auth.js';
import { adminRbacRoutes } from './admin/rbac.js';
import { adminAuditRoutes } from './admin/audit.js';
import { adminErrorRoutes } from './admin/errors.js';
import { adminEmailRoutes } from './admin/emails.js';
import { adminOperationsRoutes } from './admin/operations/index.js';
import { adminSqlRoutes } from './admin/sql.js';
import { adminDatabaseRoutes } from './admin/database.js';
import { adminSystemRoutes } from './admin/system.js';
import { adminUsersRoutes } from './admin/users.js';
import { adminDevicesRoutes } from './admin/devices.js';
import { adminServersRoutes } from './admin/servers.js';
import { adminNotificationsRoutes } from './admin/notifications.js';
import { adminCamerasRoutes } from './admin/cameras.js';
import { emailWebhookRoutes } from './email-webhooks.js';
import { youmPanelRoutes } from './youm_panel.js';
import { cameraRoutes } from './camera.js';
import { recordingUploadRoutes } from './recording_uploads.js';
import { pushTokenRoutes, preferenceRoutes, notificationRoutes } from '../notifications/index.js';
import { createSuccessResponse } from '../schemas/response.js';

export async function apiV1Routes(app: FastifyInstance): Promise<void> {
  // Base API v1 Metadata Endpoint
  app.get('/', async () => {
    return createSuccessResponse({
      name: 'ZdexCloud Control Plane API',
      version: 'v1',
      documentation: '/api/v1/health'
    });
  });

  // Register Sub-Routes
  await app.register(healthRoutes);
  await app.register(readyRoutes);
  await app.register(authRoutes);
  await app.register(adminAuthRoutes);
  await app.register(adminRbacRoutes);
  await app.register(adminAuditRoutes);
  await app.register(adminErrorRoutes);
  await app.register(adminEmailRoutes);
  await app.register(adminOperationsRoutes);
  await app.register(adminSqlRoutes);
  await app.register(adminDatabaseRoutes);
  await app.register(adminSystemRoutes);
  await app.register(adminUsersRoutes);
  await app.register(adminDevicesRoutes);
  await app.register(adminServersRoutes);
  await app.register(adminNotificationsRoutes);
  await app.register(adminCamerasRoutes);
  await app.register(deviceRoutes);
  await app.register(serverRoutes);
  await app.register(gatewayRoutes);
  await app.register(connectionRoutes);
  await app.register(endpointRoutes);
  await app.register(fileManagerRoutes);
  await app.register(planRoutes);
  await app.register(billingRoutes);
  await app.register(activityRoutes);
  await app.register(storefrontRoutes);
  await app.register(contactRoutes);
  await app.register(emailWebhookRoutes);
  await app.register(youmPanelRoutes);
  await app.register(cameraRoutes);
  await app.register(recordingUploadRoutes);
  await app.register(pushTokenRoutes);
  await app.register(preferenceRoutes);
  await app.register(notificationRoutes);
}

