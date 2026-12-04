/**
 * 数据列表分页的统一口径。
 *
 * 默认 15 条/页：设置页之外的列表页（客户 / 监控）都在首屏内解决，
 * 不靠滚动翻找；用户仍可在 10/15/20/50/100 之间切换。
 */
export const DEFAULT_PAGE_SIZE = 15
export const PAGE_SIZE_OPTIONS = [10, 15, 20, 50, 100] as const
