export function extractCtripHotelId(input) {
  const raw = String(input || '').trim()
  if (/^\d+$/.test(raw)) return raw

  let url
  try {
    url = new URL(raw)
  } catch {
    return ''
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.hostname.toLowerCase() !== 'hotels.ctrip.com') return ''

  const path = url.pathname
  const numericDetail = path.match(/^\/hotels?\/(\d+)(?:\.html)?\/?$/i)
  if (numericDetail) return numericDetail[1]

  if (/^\/hotels?\/detail\/?$/i.test(path)) {
    const queryId = url.searchParams.get('hotelId') || url.searchParams.get('hotelid') || ''
    return /^\d+$/.test(queryId) ? queryId : ''
  }

  if (/^\/hotels?\//i.test(path)) {
    const seoDetail = path.match(/(?:^|\/)[^/]*hotel-detail-(\d+)(?:\/|$)/i)
    return seoDetail?.[1] || ''
  }

  return ''
}
