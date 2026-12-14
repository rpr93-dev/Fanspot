export default function SportLoading() {
  return (
    <div className="min-h-screen" style={{ background: 'linear-gradient(135deg, #0a0a0f, #1a1a2e)' }}>
      <div className="max-w-6xl mx-auto px-4 sm:px-6 py-6 sm:py-10">
        <div className="h-4 w-28 rounded mb-8 animate-pulse" style={{ backgroundColor: 'rgba(255,255,255,0.06)' }} />

        <div className="mb-10">
          <div className="h-3 w-32 rounded mb-3 animate-pulse" style={{ backgroundColor: 'rgba(255,255,255,0.06)' }} />
          <div className="h-12 w-56 rounded mb-3 animate-pulse" style={{ backgroundColor: 'rgba(255,255,255,0.07)' }} />
          <div className="h-3 w-20 rounded animate-pulse" style={{ backgroundColor: 'rgba(255,255,255,0.05)' }} />
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
          {[...Array(8)].map((_, i) => (
            <div key={i} className="rounded-xl p-6 animate-pulse" style={{ backgroundColor: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.06)' }}>
              <div className="mx-auto mb-4 h-16 w-16 rounded-full" style={{ backgroundColor: 'rgba(255,255,255,0.06)' }} />
              <div className="mx-auto h-4 w-24 rounded" style={{ backgroundColor: 'rgba(255,255,255,0.05)' }} />
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
