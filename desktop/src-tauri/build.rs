fn main() {
    let attributes =
        tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&[
            "open_ctrip_browser",
            "open_ctrip_detail",
            "collect_ctrip_current_hotel",
            "add_ctrip_hotel_to_monitor",
            "add_ctrip_hotel_to_competitor",
            "save_upload_settings",
            "clear_upload_settings_token",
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
            "finish_ctrip_task",
            "ctrip_report_state",
            "ctrip_login_status",
            "check_portable_update",
            "install_portable_update",
        ]));
    tauri_build::try_build(attributes).expect("failed to build Tauri application")
}
