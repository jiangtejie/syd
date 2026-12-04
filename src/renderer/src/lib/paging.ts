/**
 * 数据列表分页的统一口径。
 *
 * 默认 10 条/页：设置页之外的列表页（客户 / 监控）都在首屏内解决，
 * 不靠滚动翻找；用户仍可在 10/20/50/100 之间切换。
 */
export const DEFAULT_PAGE_SIZE = 10
export const PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const
