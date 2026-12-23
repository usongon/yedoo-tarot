# 夜渡塔罗 · yedoo tarot

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

[在线抽牌](https://yedoo.usong.cc/) · [每日一牌](https://yedoo.usong.cc/#daily) · [八字排盘](https://yedoo.usong.cc/#bazi) · [代码与美术授权](#代码与美术授权) · [English](#english)

把问题写下来，或者留在心里。从 78 张牌里挑出几张，翻开一张，聊上一句。等到事情有了下文，还可以回到那天，写下「后来怎样」。

![夜渡塔罗的本机演示牌桌，左侧是问题和五种牌阵，右侧是海浪与白鹤纹样的牌背](preview/table.jpg)

## 坐上牌桌

每局重新洗牌，牌位与正逆位随本局确定。牌堆会缓缓移动，鼠标悬停或手指触碰时停下。你可以自己洗牌，也可以直接挑选。

| 牌阵 | 张数 | 怎么读 |
| --- | ---: | --- |
| 单张 | 1 | 看一个核心 |
| 三张 · 现状 | 3 | 现状、阻力、下一步 |
| 三张 · 时间线 | 3 | 过去、现在、可能走向 |
| 二选一 | 5 | 先看共同的关注点，再看两条路各自的收获和代价 |
| 凯尔特十字 | 10 | 从中心和交叉牌开始，读完周围四张，再自下而上读右侧四张 |

**边翻边聊。** 可以按顺序翻牌，中途补充细节，也可以一次翻开，直接合读。收到的解读按短语展开，点「直接显示」就能读到所有已收到的内容。重新打开旧记录时，直接看原文。

**每天留一笔。** 早上抽一张，晚上再回来。手记默认留在当前浏览器里，清除浏览器数据可能会丢失。想把某句话带进下一次对话，可以先预览，再选中引用。

## 看一张命盘

按北京时间填写公历生日和出生时间。记不清时辰可以留空，遇到节气交界会列出可能的盘面。当前版本按民用时间计算，不做出生地真太阳时校正。

![以虚构资料生成的四柱命盘，包含日主、五行分布和大运概览](preview/chart.jpg)

排盘由日历规则计算。保存后再打开，原盘、参考日期和已有解读都会保留。初读分为「命盘、回望、当下、往后、提醒」，后续追问另行追加。

游客可以抽牌和排盘。AI 解读需要可用额度，基础解读与追问分别计次。请把解读当作娱乐和自我观察的素材，重要的决定留给自己。

## 从源码开始

使用 Node.js **22.23.5** 和 pnpm **11.6.0**。在干净的工作目录里执行以下命令即可检查类型、运行本地测试、生成并校验接口定义、构建前端。

```sh
git clone https://github.com/usongon/yedoo-tarot.git
cd yedoo-tarot
pnpm install --frozen-lockfile
pnpm check
pnpm contract:generate
pnpm contract:check
pnpm web:build
```

想在浏览器里看牌堆如何停下，或解读如何一段段抵达，可以运行下面两组 Playwright 测试。它们使用模拟接口，可在没有模型密钥或数据库的环境中运行。默认使用本机 Google Chrome。

```sh
pnpm exec playwright test e2e/DeckMotion.spec.ts e2e/ChartStream.spec.ts --headed --workers=1
```

### 公开仓库的范围

公开仓库包含 Web 前端、API、解读任务进程、数据库迁移、测试和两张界面预览。功能包括塔罗抽牌、手记、八字排盘、登录、额度兑换和 AI 解读。自行部署时，请提供有权使用的牌图、MySQL 和所需的外部服务。启用登录或 AI 解读时，需要分别配置验证码渠道或模型，并由部署者提供额度签发和其他运营能力。干净检出的前端使用文字标题和系统字体。配置测试数据库或牌组后，对应集成测试才会运行。

使用 `pnpm deck:import` 导入牌义、`pnpm deck:build` 构建牌组、`pnpm deck:check --published` 校验构建产物。部署时设置 `NF_RELEASE_ROOT` 和 `NF_RELEASE_VERSION`，并用 `NF_RELEASE_MANIFEST_HASHES` 提供版本到可信清单 SHA-256 的 JSON 映射。

## 代码导览

前端用 React 和 Vite。Fastify API 与解读任务进程分别运行，通过 MySQL 8.4 持久化任务和结果。客户端通过 SSE 接收解读进度，断线后可以续读。

| 想了解什么 | 从这里读起 |
| --- | --- |
| 一副牌怎么洗、怎么翻 | [牌桌交互](web/table/) · [牌局逻辑](server/table/) · [牌组结构](deck/schema.ts) |
| 解读如何生成、续传和显示 | [模型与解读](server/ai/) · [任务与事件](server/jobs/) · [显示节奏](web/reader/pace.ts) |
| 八字怎样计算和保存 | [日历与规则](server/chart/) · [命盘界面](web/chart/) |
| 手记、隐私与解读额度 | [手记](web/history/) · [隐私](server/privacy/) · [额度账本](server/access/) |
| 另一端怎样接入 | [接口定义](contracts/) · [API 入口](apps/api.ts) · [数据库迁移](db/migrations/) |

## 代码与美术授权

Copyright 2026 usongon

**本版软件源代码采用 [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)。** 符合许可条件的第三方可以修改、部署和商用代码，须按协议保留声明并遵守第 2 条的排除规定。第 2 条排除 Anthropic 及其中列明的相关方。

**原创美术保留所有权利。** 78 张牌面、牌背、背景插画、Logo 和界面截图均不随代码授权。截图仅用于展示夜渡塔罗。发布自己的版本时，请自行准备品牌与有权使用的牌图。详见[美术与品牌使用说明](ASSETS.md)。

## English

**yedoo tarot** is a Chinese-language web app for tarot readings, journaling and BaZi charts. Choose a spread, shuffle the 78-card deck, then turn the cards over one at a time or read the whole spread together. A daily draw leaves room for a note about what happened afterwards.

[Try the web app](https://yedoo.usong.cc/) to see the original artwork. Guests can draw cards and calculate charts. AI readings require credits.

For a local build, follow the [setup commands](#从源码开始) with Node.js 22.23.5 and pnpm 11.6.0. The public repository includes the web client, API, interpretation worker, migrations, tests and two screenshots. It covers tarot, journaling, BaZi, sign-in, credit redemption and AI readings. Bring your own licensed deck, MySQL database and external services. Sign-in and AI readings require separately configured verification and model services. Each deployment supplies its own credit issuance and other operational workflows. Set `NF_RELEASE_ROOT` and `NF_RELEASE_VERSION` for your deck, and use `NF_RELEASE_MANIFEST_HASHES` to provide a JSON map of versions to trusted manifest SHA-256 hashes.

### License

Copyright 2026 usongon

This version’s software source code is licensed under the [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE). Eligible third parties may modify, deploy and use the code commercially, subject to the notice requirements and Section 2, which excludes Anthropic and the related parties it defines.

The 78 card illustrations, card back, backgrounds, logo and screenshots are excluded. All rights to these assets are reserved. The screenshots are provided only to showcase this project. See [Artwork and branding](ASSETS.md#artwork-and-branding) before publishing your own version.
