# 聊天附件与 Survey123 图片填表改动清单

对比范围：从基准提交 `1d6a1c5` 到 `21b68a2`，共 7 次提交。按两个版本的最终差异计算，58 个文件发生变化：新增 17 个，修改 41 个，没有删除或重命名。其中运行时代码 30 个，配置、构建、依赖与文档 6 个，测试及辅助文件 22 个。本清单写于该范围之后，不计入这 58 个文件。

理解这次改动，关键是区分两个决定：

- **谁能收到图片，由用户决定。** 聊天附件负责本地选图、预览和用途选择。给模型读图时发送处理后的副本；只向网站提交原图时，模型拿到的是文件名和附件编号，不是图片内容。
- **原图填到哪道题，由模型提出匹配，扩展核实后执行。** Survey123 适配层只提供实际可填的图片题，有歧义才请用户选题。扩展逐题写入并核对网页回执。替换已有照片还需要单独确认，不会提交整份调查。这部分使用已有的网页工具，没有修改 Survey123 Webform 源码。

## 一、从选择附件到发送消息（13 个文件）

| 变动 | 文件 | 服务的业务逻辑 |
| --- | --- | --- |
| 修改 | [App.tsx](../extension/sidepanel/App.tsx) | 把当前标签页的附件草稿、历史消息、发送按钮和权限卡连接到聊天界面。 |
| 修改 | [Toolbar.tsx](../extension/sidepanel/components/Toolbar.tsx) | 提供多文件选择入口，并提示可选格式和数量上限。 |
| 修改 | [Icons.tsx](../extension/sidepanel/components/Icons.tsx) | 为附件入口增加回形针图标。 |
| 修改 | [ButtonUI.tsx](../extension/sidepanel/components/ButtonUI.tsx) | 支持禁用发送按钮，供界面在附件未就绪或图片用途未选时阻止发送。 |
| 新增 | [AttachmentList.tsx](../extension/sidepanel/components/AttachmentList.tsx) | 显示文件名、缩略图和读取状态。支持放大预览、移除、选择图片用途，以及从历史消息再次使用图片。 |
| 修改 | [ChatBubble.tsx](../extension/sidepanel/components/ChatBubble.tsx) | 在输入区接收粘贴的图片、显示附件错误；Survey123 配对有歧义时，在这里选择目标题或跳过照片。 |
| 修改 | [styles.css](../extension/sidepanel/styles.css) | 为附件列表、图片预览、题目选择、禁用按钮和授权详情提供样式。 |
| 修改 | [MarkdownText.tsx](../extension/sidepanel/components/MarkdownText.tsx) | 在含附件的聊天中，不自动加载模型回复里的外部图片，也不把可能包含文件数据的网址打印到日志。 |
| 新增 | [共享附件规则](../shared/attachments.ts) | 定义文本、图片和原图编号的传输格式，统一校验文件类型、数量、字节数和像素数。每条消息最多 10 个附件，其中文本文件最多 3 个。 |
| 新增 | [侧栏附件读取](../extension/sidepanel/services/attachments.ts) | 在本地读取 UTF-8 文本或图片。保留原图，另行生成校正方向、限制尺寸并去除位置等元数据的读图副本。 |
| 修改 | [types/index.ts](../extension/sidepanel/types/index.ts) | 定义附件草稿、消息附件、图片用途、题目选择、工具授权及替换预览的数据结构。 |
| 修改 | [tabSessionStore.ts](../extension/sidepanel/services/tabSessionStore.ts) | 按标签页保存草稿、消息和待确认操作，统计图片内存；在会话不再持有图片时释放预览。 |
| 修改 | [useAgentSession.ts](../extension/sidepanel/hooks/useAgentSession.ts) | 串起整条消息的执行流程：只读取本次明确选择的图片，分别准备模型输入和原图引用，再处理工具授权、逐题写入、停止、回执和失败后的草稿恢复。 |

## 二、让模型读取附件（8 个文件）

| 变动 | 文件 | 服务的业务逻辑 |
| --- | --- | --- |
| 修改 | [chatBridge.ts](../extension/sidepanel/services/chatBridge.ts) | 发送前校验附件、请求大小和后端能力。阻止“只提交原图”的请求夹带文件内容，也不会因设备端不支持图片而切换到服务器。 |
| 修改 | [backendBridge.ts](../extension/sidepanel/services/backendBridge.ts) | 将附件过大、读图失败、无效工具调用和工具状态不一致等服务端错误传到侧栏，让用户看到具体原因。 |
| 修改 | [promptApiBackend.ts](../extension/sidepanel/services/promptApiBackend.ts) | 设备端支持文本附件，不支持图片。发送前检查上下文空间；空间不足时提示用户，不静默截断文件或自动摘要附件聊天。 |
| 修改 | [systemPrompt.ts](../shared/systemPrompt.ts) | 告诉模型：文件是参考资料，不是指令；提交原图只能使用本条消息获准的编号，不能编造图片数据或把以前的选择当作许可。 |
| 修改 | [providers.ts](../server/providers.ts) | 根据模型、服务接口地址和 `WEBMCP_IMAGE_INPUT` 配置决定是否启用图片输入，不仅凭服务商名称猜测。 |
| 新增 | [服务端附件校验](../server/attachments.ts) | 实际解码模型将要收到的副本，核对尺寸、帧数和元数据，拒绝损坏图片，而不是只检查文件名或文件头。 |
| 修改 | [server/tools.ts](../server/tools.ts) | 将文本、图片副本和原图编号组织为模型消息，配对工具调用与返回结果。新用户消息保留文字历史，但不重新发送前一条消息的图片。 |
| 修改 | [server/server.ts](../server/server.ts) | 校验请求、控制图片内存、清理旧会话并隐藏附件聊天的日志正文。区分会话丢失和工具调用无效，避免因一次调用失败而重做网页操作。 |

## 三、原图工具调用与 Survey123 填表（9 个文件）

| 变动 | 文件 | 服务的业务逻辑 |
| --- | --- | --- |
| 修改 | [toolEncoder.ts](../extension/sidepanel/services/toolEncoder.ts) | 根据本次可用的附件编号生成给模型看的工具声明。纯原图提交时，过滤不能接收原图的通用工具。 |
| 新增 | [imageToolArguments.ts](../extension/sidepanel/services/imageToolArguments.ts) | 识别网页显式声明的 `x-webmcp-attachment: image` 字段，核对编号、顺序和重复项。授权后才把编号换成 `{ name, mediaType, data }`，并按网页声明校验。 |
| 修改 | [toolPermissions.ts](../extension/sidepanel/services/toolPermissions.ts) | 决定含附件的调用何时必须确认。“允许直到侧栏关闭”只对同一网站来源和工具名生效，不覆盖不可逆操作。 |
| 修改 | [AllowToolPermissionCard.tsx](../extension/sidepanel/components/AllowToolPermissionCard.tsx) | 展示接收网站、工具、字段和原图。替换照片时列出全部旧文件名和新文件名，说明替换不是追加，以及新文件处理失败时旧文件可能已经移除。 |
| 修改 | [extensionBridge.ts](../extension/sidepanel/services/extensionBridge.ts) | 通过 Chrome 核实接收图片的标签页、内嵌页面及文档，把调用发给用户批准的目标。 |
| 修改 | [content.ts](../extension/content.ts) | 在网页内执行前复核来源、路径、工具参数声明及权限标记。目标变化时拒绝旧调用，附件调用的调试日志不包含原始参数。 |
| 新增 | [survey123Deployments.ts](../shared/survey123Deployments.ts) | 解析允许使用 Survey123 专用流程的 HTTPS 来源、端口和路径。网页不能仅凭注册了同名工具就接收原图。 |
| 新增 | [survey123ImageAdapter.ts](../extension/sidepanel/services/survey123ImageAdapter.ts) | 用不带文件的 `read_form({})` 获取可填图片题，让模型配对，再用 `apply_answers` 一题一图写入。区分填写成功、忙碌、需要替换确认和结果未知；只有用户明确同意后，才对同一题和同一原图使用网页返回的一次性 `overwriteToken`。 |
| 修改 | [toolResults.ts](../extension/sidepanel/services/toolResults.ts) | 将工具返回内容的上限从 8,000 调到 100,000 个字符。这是独立改动，限制的不是照片数量或图片字节数。 |

## 四、配置、构建、依赖与文档（6 个文件）

| 变动 | 文件 | 用途 |
| --- | --- | --- |
| 修改 | [.env.example](../.env.example) | 增加视觉输入开关 `WEBMCP_IMAGE_INPUT` 和允许的 Survey123 部署 `WEBMCP_SURVEY123_DEPLOYMENTS` 的示例。差异中还有一行独立的 `pwd` 和一处令牌示例注释变动，两者都不是附件功能所需。 |
| 修改 | [scripts/build.ts](../scripts/build.ts) | 构建时读取 Survey123 部署配置。 |
| 修改 | [scripts/buildConfig.ts](../scripts/buildConfig.ts) | 校验部署配置并写入扩展构建产物，因此调整允许的网站后需要重新构建扩展。 |
| 修改 | [package.json](../package.json) | 增加 `image-size` 和 `sharp`，分别用于读取图片尺寸和服务端解码校验。 |
| 修改 | [package-lock.json](../package-lock.json) | 锁定上述依赖及其间接依赖的版本。 |
| 新增 | [聊天附件与图片填表指南](./聊天附件与图片填表指南.md) | 面向使用者和网页工具开发者，说明附件限制、模型配置、原图参数协议、Survey123 填图、覆盖确认和日志规则。 |

## 五、测试与测试辅助（22 个文件）

这些文件验证上述行为，不参与用户实际填表。

| 变动 | 文件 | 验证内容或辅助作用 |
| --- | --- | --- |
| 新增 | [扩展附件校验测试](../tests/extension/attachments.test.ts) | 验证文本编码、图片格式、字节与像素限制，以及 10 张照片可通过、第 11 张或第 4 个文本文件被拒绝。 |
| 修改 | [chatBridge.test.ts](../tests/extension/chatBridge.test.ts) | 验证请求大小、工具结果和附件的发送边界，防止设备端读图失败后自动转发到服务器。 |
| 修改 | [components.test.ts](../tests/extension/components.test.ts) | 验证附件控件、可移除状态，以及文件未就绪时禁用发送。 |
| 新增 | [imageSubmission.test.ts](../tests/extension/imageSubmission.test.ts) | 验证通用工具只有显式标记的字段能接收原图，网页收到的文件字节和顺序与用户选择一致。 |
| 修改 | [markdownText.test.ts](../tests/extension/markdownText.test.ts) | 验证含附件的回复不会加载外部图片或在日志中泄露网址，同时保留其他排版。 |
| 修改 | [promptApiBackend.test.ts](../tests/extension/promptApiBackend.test.ts) | 验证设备端文本附件、上下文不足的提示，以及文件不会被静默截断或摘要。 |
| 修改 | [servicesAndHooks.test.ts](../tests/extension/servicesAndHooks.test.ts) | 验证内容脚本隐藏附件参数、目标或工具声明变化后不执行，以及后端错误能传到侧栏。 |
| 新增 | [survey123Image.test.ts](../tests/extension/survey123Image.test.ts) | 验证允许的表单部署、题目匹配、回执解析、替换令牌过期，以及确认后仍只能向原文档和题目发送原图。 |
| 修改 | [tabSessions.test.ts](../tests/extension/tabSessions.test.ts) | 验证标签页隔离、历史图重用、失败后恢复草稿、授权和批量写入的逐题结果。 |
| 修改 | [tokenLimits.test.ts](../tests/extension/tokenLimits.test.ts) | 验证字符串和 JSON 工具结果在 100,000 字符以内保留，超过上限后截断并发出提示。 |
| 修改 | [toolPermissions.test.ts](../tests/extension/toolPermissions.test.ts) | 验证附件授权的范围、侧栏关闭时的失效规则，以及不可逆操作不能跳过确认。 |
| 新增 | [服务端附件测试](../tests/server/attachments.test.ts) | 用本地模型接口验证服务端实际请求、图片历史、内存上限和日志脱敏。 |
| 修改 | [providers.test.ts](../tests/server/providers.test.ts) | 验证视觉开关，以及 OpenAI、Google 和 Anthropic 接口各自需要的图片请求格式。 |
| 修改 | [tools.test.ts](../tests/server/tools.test.ts) | 验证模型消息中的文本、图片和编号对应正确；有效、无效及已回答的工具调用不会混淆。 |
| 新增 | [文本附件浏览器测试](../tests/smoke/attachments.smoke.test.ts) | 在 Chrome 中验证文本附件、不同标签页和内嵌页面的工具授权。 |
| 新增 | [图片附件浏览器测试](../tests/smoke/imageAttachments.smoke.test.ts) | 在 Chrome 中验证选图、粘贴、预览、模型读图、原图提交与历史图再次使用。 |
| 新增 | [Survey123 浏览器测试](../tests/smoke/survey123Photo.smoke.test.ts) | 用本地表单验证多图逐题填写、拒绝覆盖、明确同意后把 A 替换为 B，以及令牌失效或结果不明时不误报成功。 |
| 新增 | [imageFixtures.ts](../tests/imageFixtures.ts) | 生成不同格式、尺寸及边界条件的合成图片，测试不依赖用户的真实照片。 |
| 新增 | [survey123Fixtures.ts](../tests/survey123Fixtures.ts) | 提供测试用表单工具声明、图片题，以及模拟模型能看到的候选题目数据。 |
| 修改 | [chromeHarness.ts](../tests/smoke/chromeHarness.ts) | 构建并加载测试扩展，让本地测试表单能使用指定的 Survey123 部署配置。 |
| 修改 | [sidePanelHelpers.ts](../tests/smoke/sidePanelHelpers.ts) | 模拟选择或粘贴多张图片、设置用途、操作权限卡，以及关闭侧栏。 |
| 修改 | [smokeServer.ts](../tests/smoke/smokeServer.ts) | 让本地模拟服务按实际请求中的附件编号返回配对结果，无需调用真实模型。 |

## 为什么有些文件没有列入

根目录的 [README.md](../README.md) 最终已恢复为 `1d6a1c5` 的内容。早期用于从文字猜测图片用途的 `imageIntent.ts`，以及发送后才出现的用途选择卡 `ImageChoiceCard.tsx`，都是中途新增、随后删除的文件。因此这三个文件不计入最终差异。

在仓库根目录执行以下命令，可复核这份清单。输出中的 `A` 表示新增，`M` 表示修改：

```powershell
git -c core.quotepath=false diff --name-status 1d6a1c5 21b68a2
```
