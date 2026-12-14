export default function HomeLoading() {
  return (
    <div className="min-h-screen" style={{ background: 'linear-gradient(135deg, #0a0a0f, #1a1a2e)' }}>
      <div className="max-w-5xl mx-auto px-4 sm:px-6 py-12 sm:py-16">
        <div className="text-center mb-12">
          <div className="mx-auto mb-3 h-3 w-40 rounded animate-pulse" style={{ backgroundColor: 'rgba(255,255,255,0.06)' }} />
          <div className="mx-auto mb-5 h-14 w-64 rounded animate-pulse" style={{ backgroundColor: 'rgba(255,255,255,0.07)' }} />
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-16">
          {[...Array(4)].map((_, i) => (
            <div key={i} className="rounded-xl p-6 animate-pulse" style={{ backgroundColor: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.06)' }}>
              <div className="mx-auto mb-4 h-14 w-14 rounded-full" style={{ backgroundColor: 'rgba(255,255,255,0.06)' }} />
              <div className="mx-auto h-4 w-16 rounded" style={{ backgroundColor: 'rgba(255,255,255,0.05)' }} />
            </div>
          ))}
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          {[...Array(8)].map((_, i) => (
            <div key={i} className="rounded-xl h-24 animate-pulse" style={{ backgroundColor: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.06)' }} />
          ))}
        </div>
      </div>
    </div>
  )
}
