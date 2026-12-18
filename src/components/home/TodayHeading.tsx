'use client'

import { useEffect, useState } from 'react'

/** "Friday, December 18" in the reader's own time zone (client-rendered so it never shows the server's date). */
export function TodayHeading() {
  const [label, setLabel] = useState('Today')
  useEffect(() => {
    setLabel(new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' }))
  }, [])
  return <>{label}</>
}
