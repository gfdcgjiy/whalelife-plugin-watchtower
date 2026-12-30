# 瞭望台 watchtower

统一变化收件箱：监视公开 RSS/Atom、GitHub Release 和公开网页正文文字变化。只允许公开 http/https 地址，拒绝本机/局域网地址并逐跳校验重定向；首次刷新建立基线，之后新增条目或文字变化才进收件箱。数据保存在 data/watches.json，最多 100 个来源、500 条收件箱消息。v1 刷新由页面按钮或模型工具触发，不做后台定时轮询；不绕过登录、验证码，不做抢购。工具：watch_add / watch_list / watch_refresh / watch_mark_read / watch_remove；页面 /plugins/watchtower/。

## 安装与使用

把发行包 .wlpkg.gz 通过 WhaleLife 控制台的插件管理安装并启用，打开左侧导航里的「瞭望台」页面即可。本插件只使用 WhaleLife 公开契约（ctx.tools / ctx.web / ctx.config），不直接读写主干或其他插件数据。

## 测试

单元测试位于 tests/，使用：

```powershell
& 'C:\dafeiyu\tools\node24\node.exe' --test tests\model.test.ts
```

