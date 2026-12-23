import { formatAdminURL } from 'payload/shared'

import type { DocID } from '../types.js'

export const overviewAdminPath = (adminRoute: string, slug: string): string =>
  formatAdminURL({
    adminRoute: adminRoute as `/${string}`,
    path: `/${slug}`,
  })

export const editDocumentAdminPath = (args: {
  adminRoute: string
  collection: string
  id: DocID
}): string =>
  formatAdminURL({
    adminRoute: args.adminRoute as `/${string}`,
    path: `/collections/${args.collection}/${encodeURIComponent(String(args.id))}`,
  })
