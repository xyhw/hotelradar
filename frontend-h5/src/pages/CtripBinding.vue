<template>
  <div class="page">
    <div class="card">
      <div class="page-head">
        <div class="page-title">携程采集</div>
        <div class="page-sub">携程价格采集已迁移到电脑桌面版，在「本地携程采集」中直接登录携程即可</div>
      </div>
    </div>

    <div class="card">
      <van-empty image="search" description="云端携程扫码采集已停用" />
      <div class="helper-text">
        携程价格采集现在由电脑桌面版本机完成，不再需要扫码绑定：
      </div>
      <ol class="steps">
        <li>在电脑上打开 HotelRadar 桌面版</li>
        <li>进入「本地携程采集」→ 点击「打开携程浏览器」</li>
        <li>在弹出的携程窗口里登录你的携程账号，再搜索并打开目标酒店即可采集</li>
      </ol>
      <div class="helper-text">
        登录态只保存在该电脑本地，不会上传服务器。手机端仍可查看云端已采集到的价格数据。
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
// 云端携程采集已下线：本页仅作引导，不再发起扫码绑定。
</script>

<style scoped>
.page {
  padding: 12px;
  background: #f7f8fa;
  min-height: 100vh;
}

.card {
  background: #fff;
  border-radius: 12px;
  padding: 16px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.04);
  margin-bottom: 12px;
}

.page-head {
  margin-bottom: 4px;
}

.page-title {
  font-size: 18px;
  font-weight: 700;
  color: #222;
}

.page-sub {
  margin-top: 6px;
  font-size: 12px;
  color: #999;
}

.steps {
  margin: 12px 0;
  padding-left: 20px;
  font-size: 13px;
  color: #444;
  line-height: 1.9;
}

.helper-text {
  margin-top: 12px;
  font-size: 12px;
  color: #888;
  line-height: 1.6;
}
</style>
