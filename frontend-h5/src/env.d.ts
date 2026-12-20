// .vue 单文件组件的 TypeScript 类型声明
// 说明：本项目未启用 vue-tsc 严格类型检查（vite build 使用 esbuild 转译），
// 此文件让编辑器/LSP 能解析 .vue 模块导入，消除 TS2307 固有误报。
declare module '*.vue' {
  import type { DefineComponent } from 'vue'
  const component: DefineComponent<{}, {}, any>
  export default component
}

declare const __HOTELRADAR_DESKTOP__: boolean
declare const __HR_CLOUD_API__: string
