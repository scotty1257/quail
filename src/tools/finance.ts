import { companyTool } from './finance/company';
import { quoteTool } from './finance/quote';

/**
 * The finance tools in the order ask and chat mode list them (part of the cached prompt prefix): market prices, and
 * company figures. Both read Yahoo Finance, which needs no key.
 */
export const financeTools = [quoteTool, companyTool];
