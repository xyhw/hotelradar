export function createPortableUpdater(state, invoke, subscribeProgress = async () => () => {}) {
  let availableUpdate = null
  const errorMessage = (error, fallback) => typeof error === 'string' ? error : error?.message || fallback
  const checkForUpdate = async function () {
    if (state.status === 'checking' || state.status === 'downloading') return
    if (state.status === 'available' && availableUpdate) {
      state.status = 'downloading'
      state.message = `正在准备下载 ${availableUpdate.version}…`
      state.progress = { phase: 'starting', received: 0, total: availableUpdate.downloadSize || 0, percent: 0 }
      try {
        const unlisten = await subscribeProgress((event) => {
          const payload = event?.payload || event || {}
          const total = Number(payload.total) || state.progress?.total || availableUpdate?.downloadSize || 0
          const received = Math.max(0, Number(payload.received) || 0)
          const percent = total > 0 ? Math.min(100, Math.floor(received / total * 100)) : 0
          const phase = payload.phase || 'downloading'
          state.progress = { phase, received, total, percent }
          const receivedMb = (received / 1024 / 1024).toFixed(1)
          const totalMb = total > 0 ? (total / 1024 / 1024).toFixed(1) : '?'
          if (phase === 'verifying') state.message = '下载完成，正在验证更新签名…'
          else state.message = `正在下载更新 ${percent}%（${receivedMb} / ${totalMb} MB）`
        })
        state.message = '连接更新服务器…'
        try {
          await invoke('install_portable_update')
        } finally {
          unlisten?.()
        }
        state.message = '更新已验证，正在关闭并替换程序…'
        state.progress = { phase: 'installing', received: availableUpdate.downloadSize || 0, total: availableUpdate.downloadSize || 0, percent: 100 }
        availableUpdate = null
      } catch (error) {
        state.status = 'error'
        state.message = errorMessage(error, '更新下载失败，请检查网络后重试')
      }
      return
    }
    state.status = 'checking'
    availableUpdate = null
    state.progress = null
    state.message = '正在检查可用更新…'
    try {
      const result = await invoke('check_portable_update')
      if (!result.available) {
        state.status = 'current'
        state.message = result.message || `当前版本 ${result.currentVersion} 已是最新`
        return
      }
      availableUpdate = result
      state.status = 'available'
      const sizeMb = (result.downloadSize / 1024 / 1024).toFixed(1)
      state.progress = { phase: 'available', received: 0, total: result.downloadSize || 0, percent: 0, version: result.version }
      state.message = `新版本 ${result.version} · ${sizeMb} MB`
    } catch (error) {
      state.status = 'error'
      state.message = errorMessage(error, '检查更新失败，请检查网络后重试')
    }
  }
  checkForUpdate.dismiss = () => {
    if (state.status === 'available') {
      availableUpdate = null
      state.status = 'idle'
      state.progress = null
      state.message = ''
    }
  }
  return checkForUpdate
}
