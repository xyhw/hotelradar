# HotelRadar Windows 桌面 PoC

本目录是隔离的 Tauri 桌面验证壳，不复制 H5 源码。`tauri build` 会先构建 `../frontend-h5`，再把其生产产物嵌入桌面主窗口；应用菜单“打开携程浏览器”会打开独立的携程登录 WebView。

## Windows 前置条件

- Node.js 22、Rust 稳定版（MSVC）、Visual Studio C++ Build Tools、Windows SDK、WebView2 Runtime。
- 项目 `.cargo/config.toml` 使用 `rsproxy.cn` 下载 Rust 依赖。
- 本机验证命令将 `C:\BuildTools` 的编译器加入 `PATH`；如安装路径不同，请先运行 Visual Studio 开发者命令提示或 `vcvars64.bat`。

## 构建

```powershell
cd desktop
npm install
$env:PATH="$env:USERPROFILE\.cargo\bin;C:\BuildTools\VC\Tools\MSVC\14.44.35207\bin\Hostx64\x64;$env:PATH"
npm run tauri -- build --debug
```

构建成功后原生程序位于 `src-tauri/target/debug/desktop.exe`。该模式是调试产物，不是最终签名安装包；安装包使用 `npm run tauri -- build`。

## 当前验证边界

- 主窗口复用 H5，但生产环境的绝对 API 地址/跨域配置仍需按部署环境配置。
- 携程 WebView 在用户本地拦截携程详情页自身的房态接口并上传到 `/api/desktop/ctrip/collect`；不导出 Cookie，也不向其他站点桥接能力。
- 登录、搜索、酒店详情和本地采集链路需人工与后续代码验证；本 PoC 尚未改变云端携程采集逻辑。

## 本地采集入口与携程搜索修复（2026-12-13）

- 已移除顶部小菜单，桌面主窗口改为固定侧栏，高亮“本地携程采集”主导航；手机 H5 底部提供对应状态入口。
- 本地采集页面通过 `open_ctrip_browser` 命令打开携程窗口，未登录用户会先进入 HotelRadar 登录页。
- 携程窗口处理 `window.open`：复用同一携程 WebView 和会话 profile 打开新链接，解决首页搜索酒店详情无法打开的问题。

## 手动采集使用步骤

1. 运行新版桌面程序，登录 HotelRadar，点击左侧“本地携程采集”。
2. 填写现有 HotelRadar 云端 API 地址（不含 `/api`），点击“保存云端连接”，再打开携程浏览器。
3. 在携程窗口登录，搜索并打开酒店详情页，展开房型列表。采集使用携程页面当前显示的入住、离店日期，无需在采集面板重复选择。
4. 点击右下角“采集当前酒店”。采集器拦截携程详情页自身发出的 `getHotelRoomListInland` 房态接口响应（约 170KB，含 `saleRoomMap`/`physicRoomMap`），由后端统一解析房型、价格、库存与餐食/取消方案，不再用页面文本猜测价格；等待期内会自动滚动页面触发房型懒加载。只有成功上传 `/api/desktop/ctrip/collect` 才显示同步成功。
5. 首次采集某酒店前，需先在 HotelRadar“我的酒店”添加这家携程酒店，否则后端返回 `HOTEL_NOT_MONITORED`。

本地采集接口已加入鉴权、日期和酒店归属校验、房态归一化及幂等键。详见下方“采集实现修正（2026-12-16）”。

## Windows 实测（2026-12-13）

- `npm run tauri -- build --debug` 原生编译成功，生成 `src-tauri/target/debug/desktop.exe`。
- 实际运行出现 `HotelRadar` 主窗口；菜单“浏览器 → 打开携程浏览器”通过原生窗口消息触发后，进程标题切换为“携程浏览器”，证明独立携程窗口已创建。
- 首次完整 `tauri build` 的 MSI 打包步骤下载 WiX 工具失败（`Peer disconnected`）；重试后成功生成 MSI（约 2.29 MiB），并通过 `msiexec` 静默安装、启动验证。
- `cargo build --release` 已另行编译通过，产物为 `src-tauri/target/release/desktop.exe`。
- 安装版已通过 Windows UI Automation 检查到 H5 登录文案，以及携程“登录首页”、账号密码、扫码登录等实际页面控件，证明携程页面不只是窗口创建而是真实渲染成功。
- 携程浏览器使用 `app_local_data_dir()/ctrip-browser-profile` 独立目录，已确认该目录创建；但用户登录持久性、酒店详情浏览和本地数据采集尚未验证。

## 采集实现修正（2026-12-16）

定位到此前“采集无反应”的根因并修复：

- **根因一（代码层）**：旧版注入脚本在文档起点调用面板注入，`document.body` 为空时抛错，导致整个脚本中断、按钮不工作。已加空值保护并把初始化拆分为独立 try。
- **根因二（技术路线）**：此前依赖在 DOM 里找 `¥` 文本猜价格，命中大量广告/推荐价（如 ¥3000/¥19），且从未拿到真实房型。实测证明房态来自接口而非静态 DOM。
- **现行方案**：在携程 WebView 内 `fetch`/`XHR` 拦截 `getHotelRoomListInland`（也匹配 `getHotelRoomList`/`RoomList`/`saleRoom`），只保留真正含 `saleRoomMap` 的响应；由后端 `parseRoomListResponse` 统一解析。页面 DOM 价格兜底与 `ctrip-room-dom.js` 已移除。
- **日期**：从 URL 的 `checkIn/checkOut`、日期输入框，或页面顶部“12月16日(周三) - 12月17日(周四)”文本推导，无需额外日期按钮。
- **登录门禁**：未登录时接口返回 `isHidePrice`/“登录看低价”，后端返回 409 `CTRIP_LOGIN_WALL`，提示在携程窗口登录后重试；用户登录态复用 `ctrip-browser-profile` 持久化。

真实验证证据（2026-12-16，headless Edge + 测试酒店 `88524337`）：

- 拦截到 `https://m.ctrip.com/restapi/soa2/33278/getHotelRoomListInland`，响应 178,434 字节，含完整 `saleRoomMap`。
- 后端解析出 7 个真实房型，例如“豫·只有河南·高级景观大床房/双床房”“豪华景观大床房”，含餐食·取消方案与配额。
- 采集面板读取默认日期 `2026-12-16 → 2026-12-17`，并以正确 `hotelId=88524337` 触发上传桥。
- 经本地测试后端验证：首次上传 `201`（2 房型、minPrice 328、checkIn 2026-12-16），重复提交返回 `200 duplicate:true` 同一条记录，幂等生效。

**仍待确认**：登录真实携程账号后的 WebView 内点击上传全链路、生产 MongoDB 落库与机器人/报表触达。界面与接口解析、上传与幂等链路已通过实测，但端到端“真实账号→落库→通知”需在登录态下再跑一次确认。