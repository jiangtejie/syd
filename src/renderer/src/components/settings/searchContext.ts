import { createContext } from 'react'

/**
 * 设置页搜索词（空串 = 不过滤）。
 * 单独一个文件：从组件文件里导出 context 会破坏 react-refresh 的「只导出组件」约定。
 * 其它入口不提供 provider，SettingsCard 行为不变。
 */
export const SettingsQueryContext = createContext('')
