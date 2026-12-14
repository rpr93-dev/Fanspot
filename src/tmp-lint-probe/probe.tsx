'use client'
import { useCallback, useEffect, useState } from 'react'

// P1: external useCallback with sync setState, called from effect (MockDraftRoom shape)
export function P1({ dep }: { dep: string }) {
  const [loading, setLoading] = useState(false)
  const load = useCallback(async () => {
    setLoading(true)
    await Promise.resolve(dep)
    setLoading(false)
  }, [dep])
  useEffect(() => {
    let done = false
    const run = async () => {
      await load()
    }
    void run()
    return () => { done = true }
  }, [load])
  return <div>{String(loading)}</div>
}

// P2: pure sync effect body wrapped in local async (team page 209 shape)
export function P2({ dep }: { dep: number }) {
  const [v, setV] = useState(0)
  useEffect(() => {
    const apply = async () => {
      setV(dep * 2)
    }
    void apply()
  }, [dep])
  return <div>{v}</div>
}

// P3: conditional sync setState + return, async-wrapped (NGP 473 shape)
export function P3({ dep }: { dep: string }) {
  const [checked, setChecked] = useState(false)
  useEffect(() => {
    const run = async () => {
      if (!dep) { setChecked(true); return }
      await Promise.resolve(dep)
      setChecked(true)
    }
    void run()
  }, [dep])
  return <div>{String(checked)}</div>
}
