import { z } from 'zod';
import { workflowGraphSchema } from './workflow.js';

/**
 * Ready-to-use workflows that ship with the lab.
 *
 * The contract lives here, with every other contract, because three consumers
 * need it: `@homelab/templates` declares the catalogue against it, the API
 * serves it, and the dashboard renders it. The catalogue itself is data and
 * stays in its own package.
 *
 * A template is exactly the shape `POST /workflows/import` already accepts,
 * plus the metadata a gallery needs. Reusing the import format rather than
 * inventing a second one means any exported workflow is a valid template.
 */

export const templateSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** One line for the gallery card. */
  summary: z.string(),
  /** What it does, and what to change after installing it. */
  description: z.string(),
  category: z.enum(['ai', 'monitoring', 'reporting', 'integration']),
  /** A lucide icon name. */
  icon: z.string(),
  /**
   * Credential types the workflow needs before it can run.
   *
   * Shown in the gallery so an operator knows what to set up *before*
   * installing, rather than discovering it as a red node afterwards.
   */
  requiredCredentials: z.array(z.string()).default([]),
  /**
   * Credential types the template *uses* but installs without — the extra
   * platforms a cross-post reaches. A node whose account is unset simply
   * fails its own branch, so the gallery says "add these for the rest"
   * rather than refusing the install.
   */
  recommendedCredentials: z.array(z.string()).default([]),
  /** Set when the workflow needs a webhook URL or a schedule to be useful. */
  setup: z.array(z.enum(['webhook', 'schedule'])).default([]),
  /** Notes rendered after installing. */
  afterInstall: z.array(z.string()).default([]),
  graph: workflowGraphSchema,
});
export type WorkflowTemplate = z.infer<typeof templateSchema>;

/** What the gallery shows — everything but the graph, which is large. */
export const templateSummarySchema = templateSchema.omit({ graph: true });
export type TemplateSummary = z.infer<typeof templateSummarySchema>;
