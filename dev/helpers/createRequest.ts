import type { PayloadRequest, SanitizedConfig } from 'payload'

import { createPayloadRequest } from 'payload'

/**
 * Builds a PayloadRequest for calling an endpoint handler directly in an integration test:
 *
 *   const req = await createRequest(config, 'http://localhost:3000/api/scheduled-drafts/list')
 *   const response = await handler(req)
 */
export const createRequest = (
  config: Promise<SanitizedConfig> | SanitizedConfig,
  url: string,
  init?: RequestInit,
): Promise<PayloadRequest> =>
  createPayloadRequest({ config, request: new Request(url, { method: 'GET', ...init }) })
