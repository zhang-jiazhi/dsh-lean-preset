/**
 * 宿主在运行期提供的客户端库没有随包类型声明，这里给出最小 ambient 声明。
 *
 * 刻意写成宽松类型而不是 `any` 全逃逸：`DisclosureRow` 是一个 React 组件，
 * 只约束"能被 jsx 调用"这一个事实，组件本身的 props 校验留给宿主。
 */

declare module '@deepseek-ai/dsh-client-ui-primitives' {
  import type { ComponentType, ReactNode } from 'react'

  /** 可折叠行：折叠时只显示一行摘要，展开后显示任意内容。 */
  export const DisclosureRow: ComponentType<{
    icon?: ReactNode
    title?: ReactNode
    open?: boolean
    expandable?: boolean
    onToggle?: () => void
    expandOnRowClick?: boolean
    keepContentWhenOpen?: boolean
    rowClassName?: string
    collapsedContent?: ReactNode
    children?: ReactNode
  }>
}
