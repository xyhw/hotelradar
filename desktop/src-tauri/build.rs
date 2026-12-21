fn main() {
    let attributes =
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "open_ctrip_browser",
            "collect_ctrip_current_hotel",
            "add_ctrip_hotel_to_monitor",
            "save_upload_settings",
            "desktop_api_request",
            "local_store_set",
            "local_store_get",
            "outbox_sync",
            "outbox_stats",
            "local_collections_list",
            "local_collections_get",
            "outbox_clear_synced",
            "outbox_retry_failed",
            "finish_ctrip_collection",
        ]));
    tauri_build::try_build(attributes).expect("failed to build Tauri application")
}
