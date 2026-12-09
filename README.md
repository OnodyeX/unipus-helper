# unipus-helper

U校园（Unipus）练习页的油猴答题助手 **v5**：一次读取整页所有题目 → 调 OpenAI 兼容接口作答 → 按需填进页面。

> 单文件用户脚本，无后端、无上报；API Key 只存在你自己的浏览器里。

## 它做什么

- **整页处理**：一页 8 题、15 题都能一次读完，不是只认第一题
- **题型覆盖**：单选、多选、判断、填空、翻译、写作；阅读理解页会连课文一起发给模型
- **三个独立开关**：自动填答（默认开）、自动提交（默认关）、自动翻页（默认关）
- **能停**：跑的过程中点「停止」，提交和翻页前都会再检查一次，不会被继续点下去
- **不瞎填**：每题填完回读页面确认确实写上了；模型只回字母、回「信息不足」、给出不存在的选项，一律重问一次，仍不合规就留空，不会把垃圾填进答题框
- **失败即停**：一题没填上，整页不提交

## 安装

1. 浏览器装 [Tampermonkey](https://www.tampermonkey.net/)（或 Violentmonkey）
2. 点这里安装脚本：[unipus-helper.user.js](https://fastly.jsdelivr.net/gh/OnodyeX/unipus-helper@v5.3.2/unipus-helper.user.js)
   （Tampermonkey 会自动弹出安装页；也可以在管理面板里「从 URL 安装」）
   - 国内直连 `raw.githubusercontent.com` 经常被重置，所以安装/更新地址走 jsDelivr 镜像
   - 装好后脚本会按版本号自动更新（更新地址 `@main`）；镜像没刷新时把 `fastly` 换成 `gcore` 再试
   - 想装最新版又遇到缓存，用 `.../gh/OnodyeX/unipus-helper@main/unipus-helper.user.js`（等几分钟）
3. 打开任意 `unipus.cn` 练习页，右下角出现「答题助手 v5」面板

## 使用

1. 首次使用：展开面板里的「设置（模型 / Key）」
   - Base URL：OpenAI 兼容地址，DeepSeek 默认 `https://api.deepseek.com/v1`
   - 模型：如 `deepseek-chat`
   - API Key：必填，只存本地
2. 确认题目已经加载出来，点 **开始处理本页**
3. 面板会一题一题报进度；填完显示「已填好，请核对后自行提交」
4. 想连提交一起做，就打开「自动提交」——**建议先手动核对一页再开**

快捷键：`Alt+Q` 处理本页，`Alt+S` 停止，`Alt+F` 只把答案填进页面。

## 已知限制

- 只处理「题目直接渲染在页面里」的练习页；听力、视频、口语题不处理
- 阅读材料超过 6000 字符会截断
- 一页题越多，耗时越长（每题一次请求）
- AI 仍可能答错；**首答分只有一次，开自动提交前请自己确认**

## 友情链接

这个脚本是站在别人肩膀上改出来的，一并致谢：

- [Tampermonkey](https://www.tampermonkey.net/) — 脚本运行环境，没有它就没有「装个脚本」这件事
- [Violentmonkey](https://violentmonkey.github.io/) — 另一款可用的用户脚本管理器
- [DeepSeek 开放平台](https://platform.deepseek.com/) — 默认接入的模型接口，便宜且够用
- [OpenAI API 兼容格式](https://platform.openai.com/docs/api-reference) — 面板里「Base URL / 模型」就是按这套协议对接的

以及：

- 原始脚本作者 **wenliu**（脚本头部的 `@author` 保留原样），v5 是在其思路上重写的
- 本项目的前身：v3/v4 版本与另一份「半自动 · 优化版」实现，v5 的模块划分、Shadow DOM 面板、答案规整逻辑都借鉴自它们

## 相关文档

- [使用说明.md](使用说明.md) — 安装、开关、常见问题与逐条验证记录

## 免责声明

仅供个人学习与技术研究使用。使用本脚本可能违反平台的服务条款，由此产生的成绩、账号等后果由使用者自行承担。请勿用于任何形式的作弊或商业用途。

## License

MIT
