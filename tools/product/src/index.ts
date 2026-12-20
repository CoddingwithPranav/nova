import { improveTool } from './improve.js';
import { layoutTool } from './layout.js';
import { miniappFixTool, miniappTool } from './miniapp.js';
import { outlineTool } from './outline.js';
import { packageTool } from './package.js';
import { problemsTool } from './problems.js';
import { promoTool } from './promo.js';
import { qualityTool } from './quality.js';
import { templateTool } from './template.js';
import { workbookTool } from './workbook.js';

export { improveTool, layoutTool, miniappFixTool, miniappTool, outlineTool, packageTool, problemsTool, promoTool, qualityTool, templateTool, workbookTool };
export * from './print.js';

/**
 * The digital-product nodes, in the order a product is made
 * (docs/tools/product.md).
 */
export const productNodes = [
  problemsTool,
  outlineTool,
  workbookTool,
  templateTool,
  miniappTool,
  miniappFixTool,
  layoutTool,
  qualityTool,
  improveTool,
  packageTool,
  promoTool,
] as const;
