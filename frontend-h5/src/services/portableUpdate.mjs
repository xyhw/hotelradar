export function createPortableUpdater(state, invoke) {
  let availableUpdate = null
  const errorMessage = (error, fallback) => typeof error === 'string' ? error : error?.message || fallback
  return async function checkForUpdate() {
    if (state.status === 'checking' || state.status === 'downloading') return
    if (state.status === 'available' && availableUpdate) {
      state.status = 'downloading'
      state.message = `正在下载 ${availableUpdate.version}，完成后将自动重启…`
      try {
        await invoke('install_portable_update')
        state.message = '更新已验证，正在关闭并替换程序…'
        availableUpdate = null
      } catch (error) {
        state.status = 'error'
        state.message = errorMessage(error, '更新下载失败，请检查网络后重试')
      }
      return
    }
    state.status = 'checking'
    state.message = '正在检查可用更新…'
    availableUpdate = null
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
      state.message = `发现新版本 ${result.version}（${sizeMb} MB），点击更新后将自动重启${result.body ? `：${result.body}` : ''}`
    } catch (error) {
      state.status = 'error'
      state.message = errorMessage(error, '检查更新失败，请检查网络后重试')
    }
  }
}
