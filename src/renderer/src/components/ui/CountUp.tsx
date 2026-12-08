import { useEffect, useRef, useState } from 'react'

/**
 * 数字滚动：值变化时用 `duration` 从旧值补间到新值（easeOutCubic）。
 *
 * 为什么单独做一个组件：仪表盘上的数字（客户总数、待回复、问题计数）是"读数"，
 * 突变会让人以为是刷新；补间 300ms 才像一块表在跳数。系统开启"减少动效"时直接跳变。
 */
export default function CountUp({
  value,
  duration = 320,
  className
}: {
  value: number
  duration?: number
  className?: string
}): React.JSX.Element {
  const [shown, setShown] = useState(value)
  const fromRef = useRef(value)
  const rafRef = useRef<number | null>(null)

  useEffect(() => {
    const from = fromRef.current
    if (from === value) return
    const reduce =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduce) {
      fromRef.current = value
      // eslint-disable-next-line react-hooks/set-state-in-effect -- 减少动效时直接跳到终值(动画分支的反面)
      setShown(value)
      return
    }
    const started = performance.now()
    const step = (now: number): void => {
      const t = Math.min(1, (now - started) / duration)
      const eased = 1 - Math.pow(1 - t, 3)
      setShown(Math.round(from + (value - from) * eased))
      if (t < 1) rafRef.current = requestAnimationFrame(step)
      else fromRef.current = value
    }
    rafRef.current = requestAnimationFrame(step)
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
      fromRef.current = value
    }
  }, [value, duration])

  return <span className={className}>{shown}</span>
}
