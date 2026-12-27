export function buildHotelPath(hotelId) {
  const id = String(hotelId || '').trim()
  return id ? '/hotel?h=' + encodeURIComponent(id) : '/hotel'
}

function appendHotelQuery(path, hotelId) {
  if (!hotelId) return path
  const hashIndex = path.indexOf('#')
  const hash = hashIndex >= 0 ? path.slice(hashIndex) : ''
  const withoutHash = hashIndex >= 0 ? path.slice(0, hashIndex) : path
  const queryIndex = withoutHash.indexOf('?')
  const query = new URLSearchParams(queryIndex < 0 ? '' : withoutHash.slice(queryIndex + 1))
  if (query.get('h')?.trim()) return path
  if (query.has('h')) {
    query.delete('h')
    const remainingQuery = query.toString()
    return withoutHash.slice(0, queryIndex) + '?' + (remainingQuery ? remainingQuery + '&' : '') + 'h=' + encodeURIComponent(hotelId) + hash
  }
  return withoutHash + (queryIndex < 0 ? '?' : '&') + 'h=' + encodeURIComponent(hotelId) + hash
}

export function resolveAlertPath(alert = {}) {
  const hotelId = String(alert?.hotelId || '').trim()
  const action = String(alert?.actionUrl || '').trim()
  if (!action) return hotelId ? buildHotelPath(hotelId) : '/decision'
  const path = action.split(/[?#]/, 1)[0]
  if (path === '/hotel' || path === '/circle' || path.startsWith('/circle/competitor/')) {
    return appendHotelQuery(action, hotelId)
  }
  return action
}

export function resolveHotelContext(hotels, explicitId = '', globalId = '') {
  const has = (id) => !!id && hotels.some((hotel) => String(hotel.hotelId) === String(id))
  if (explicitId) return has(explicitId) ? String(explicitId) : ''
  if (has(globalId)) return String(globalId)
  return String(hotels[0]?.hotelId || '')
}
