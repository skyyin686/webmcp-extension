# WebMCP Extension开发交接指南

## 一、原版与改动版的差异

本文用“原版”指未经本项目修改的 WebMCP 示例扩展，用“改动版”指在原版上增加了聊天附件、Survey123 图片填表、带图读表和写后复查的扩展。

| 场景 | 原版 | 改动版 |
| --- | --- | --- |
| 从聊天提供资料 | 用户输入文字，没有聊天附件通道。 | CSV、Markdown、JSON 和静态 PNG、JPEG、WebP。每条消息最多 10 个附件，其中文本最多 3 个。可粘贴图片、预览、移除或从历史消息重新选用。 |
| 从附件取值填题 | 模型能调用网页工具，但扩展不负责读取本地附件。 | 模型可以从 CSV 或图片副本提取值，再调用工具填普通字段。例如把照片上的 `L005` 填入“路灯编号”，网页收到的是字符串。设备端模型只支持文本附件。 |
| 把文件本身交给网页 | 没有从本地文件到工具参数的绑定。 | 用户可以按图选择“读图”“提交原图”或两者。通用工具显式声明图片字段后，扩展能把本次选中的编号换成原图。 |
| 填写 Survey123 图片题 | 没有针对该表单的图片写入流程。 | 在允许的部署上读取实际题目、为多张照片配对、逐题写入、逐张报告结果。歧义项由用户决定；已有照片须另行确认替换。 |
| 让模型读取网页配图 | 工具结果主要作为文本或 JSON 返回；没有传作者配图的专用通道。 | 一次 `read_form({})` 可把题目文字和全部作者配图作为同一工具结果发给模型。对同一表单取得写入回执后，可在同轮重新读取最新状态。 |
| 权限、历史和输出限制 | 已有一般工具授权、会话管理和日志；工具文本上限为 8,000 字符。 | 增加附件授权、侧栏期间的网站工具授权、图片批次分享和日志脱敏。新用户消息不自动重发旧像素。普通工具文本上限改为 100,000 **字符**，不是图片大小或工具调用次数。 |

**支持边界：**Survey123 专用原图写入只支持可填写的普通 `Image` 题，不写重复记录里的图片题，也不因填图而提交整份调查。没有接通 `File upload` 或 `Audio` 题的原文件通道。能读 CSV 内容，不等于能把 CSV 原文件上传给文件题。这里改的是扩展和配套服务，不是 Survey123 Webform。

## 二、代码改动地图

遇到问题时，按职责选入口。特别注意三个同名附件模块：共享层定义“什么数据合法”，侧栏读取“用户选的文件”，服务端验证“实际将交给模型的像素”。

| 改动位置 | 接手时从哪里看 |
| --- | --- |
| 侧栏界面 | [App.tsx](../extension/sidepanel/App.tsx) 连接当前标签页状态；[Toolbar.tsx](../extension/sidepanel/components/Toolbar.tsx) 接收文件；[AttachmentList.tsx](../extension/sidepanel/components/AttachmentList.tsx) 管预览、用途和复用；[ChatBubble.tsx](../extension/sidepanel/components/ChatBubble.tsx) 管粘贴和配对选择；[AllowToolPermissionCard.tsx](../extension/sidepanel/components/AllowToolPermissionCard.tsx) 展示具体授权。按钮、图标和[样式](../extension/sidepanel/styles.css)配合这些交互；[MarkdownText.tsx](../extension/sidepanel/components/MarkdownText.tsx) 阻止附件聊天自动加载回复中的外部图片。 |
| 会话与文件生命周期 | [useAgentSession.ts](../extension/sidepanel/hooks/useAgentSession.ts) 串起发送、模型调用、网页执行、确认和复查；[tabSessionStore.ts](../extension/sidepanel/services/tabSessionStore.ts) 隔离不同标签页，管理草稿、文件内存和预览地址；[侧栏类型](../extension/sidepanel/types/index.ts)定义消息及待确认状态。 |
| 附件处理与模型后端 | [共享附件规则](../shared/attachments.ts)、[侧栏文件读取](../extension/sidepanel/services/attachments.ts)、[服务端像素校验](../server/attachments.ts) 分别负责约束、生成副本和解码验证。[chatBridge.ts](../extension/sidepanel/services/chatBridge.ts) 校验并选择后端，[backendBridge.ts](../extension/sidepanel/services/backendBridge.ts) 处理服务端响应和错误，[promptApiBackend.ts](../extension/sidepanel/services/promptApiBackend.ts) 处理设备端文本附件。 |
| 工具参数、授权和执行 | [toolEncoder.ts](../extension/sidepanel/services/toolEncoder.ts) 生成模型可见的工具声明；[imageToolArguments.ts](../extension/sidepanel/services/imageToolArguments.ts) 绑定编号、展开原图；[toolPermissions.ts](../extension/sidepanel/services/toolPermissions.ts) 判断是否需要用户同意；[extensionBridge.ts](../extension/sidepanel/services/extensionBridge.ts) 锁定标签页、框架和文档；[content.ts](../extension/content.ts) 在网页内核验后执行工具。 |
| Survey123 读写 | [survey123Deployments.ts](../shared/survey123Deployments.ts) 限定允许的 HTTPS 来源和路径；[survey123ImageAdapter.ts](../extension/sidepanel/services/survey123ImageAdapter.ts) 识别表单、生成候选题、解析写入和覆盖回执；[toolResults.ts](../extension/sidepanel/services/toolResults.ts) 从读表结果拆出作者配图；[formToolImages.ts](../shared/formToolImages.ts) 定义并校验工具结果图片的传输格式。 |
| 配套服务 | [server/server.ts](../server/server.ts) 负责请求限制、会话、图像内存和日志脱敏；[server/providers.ts](../server/providers.ts) 选择支持相应图像输入的服务接口；[server/tools.ts](../server/tools.ts) 把消息组装成模型 SDK 接受的格式，**不执行网页工具**。[systemPrompt.ts](../shared/systemPrompt.ts) 告诉模型如何使用附件和配图；真正的权限、字段和大小检查不靠提示词。 |
| 配置、构建、依赖 | [配置示例](../.env.example)列出了 `WEBMCP_IMAGE_INPUT`（服务端读图能力，改后重启服务）和 `WEBMCP_SURVEY123_DEPLOYMENTS`（允许接入的表单部署）。后者由[构建入口](../scripts/build.ts)读取并在[构建配置](../scripts/buildConfig.ts)中校验和注入，改后须重新构建并加载扩展。[依赖清单](../package.json)及其[锁文件](../package-lock.json)增加了 `image-size` 和 `sharp`。不要把真实密钥写入示例。 |

[原版说明](../README.md)保留了原版的内容。[历史改动清单](./change.md)记录了聊天附件和图片填表的改动，不含后续的带图读表和写后复查。这两项可对照[工具结果图片协议](../shared/formToolImages.ts)、[带图读表单测](../tests/extension/survey123Read.test.ts)和[浏览器回归测试](../tests/smoke/survey123Read.smoke.test.ts)阅读。

要核对文件清单或查看单个文件的差异，在改动版的仓库根目录运行以下命令。输入指向原版的 Git 引用（例如分支名或标签名）；`HEAD` 表示改动版当前检出的提交。

```powershell
$originalRef = Read-Host '请输入原版的 Git 引用'
git -c core.quotepath=false diff --name-status $originalRef HEAD
git diff $originalRef HEAD -- server/tools.ts
```

## 三、核心业务链路与代码入口

### 1. 聊天图片或 CSV → 模型读取 → 用提取的值填题

以“读出铭牌上的编号，填入编号题”为例。侧栏的 `handleAddAttachments` 为文件分配 `att_…` 编号。[`readAttachment`](../extension/sidepanel/services/attachments.ts) 保留 `localImage.original`，另行缩放、重新编码出不含拍摄位置等元数据的 `localImage.vision`。CSV 走同一模块的 `readTextAttachment`，读出 UTF-8 文本，不转成图片。

点击发送时，[`useAgentSession`](../extension/sidepanel/hooks/useAgentSession.ts) 按用户对**本条消息**的选择构造 `attachments`。读图副本以 Base64 通过 JSON 传到服务端；[`appendTurnMessages`](../server/tools.ts) 把它放入独立的图片输入部分，而非拼进提示词。模型识别出 `L005` 后，可以提出填写字符串的工具调用。侧栏按一般授权规则执行，网站不需要获得原图。普通追问不重传旧图；“再次使用”只是把指定图片放回草稿，不会继承上次用途。

回归入口：[文本附件与参数授权](../tests/smoke/attachments.smoke.test.ts)、[读图与原图分流](../tests/smoke/imageAttachments.smoke.test.ts)。

### 2. 聊天原图 → 网页工具或 Survey123 图片题

- **通用网页工具：**[`buildToolDecls`](../extension/sidepanel/services/toolEncoder.ts) 将声明可接收原图的参数投影为可选附件编号。模型返回编号后，[`bindOriginalImages` 和 `materializeOriginalImages`](../extension/sidepanel/services/imageToolArguments.ts) 分别负责绑定与展开，中间隔着用户授权。扩展按网页原始参数结构校验，再由内容脚本调用 `document.modelContext.executeTool`。
- **Survey123 专用写入：**[`prepareSurveyPhotos`、`matchSurveyPhotos` 和 `writeSurveyPhoto`](../extension/sidepanel/services/survey123ImageAdapter.ts) 依次定位表单、确定哪张图填哪道题、逐张写入。该通道默认关闭；对嵌入式表单，外层页面和实际执行工具的框架都必须匹配部署配置。内部先调用 `read_form({})` 找真实路径；给模型规划时只提供候选题名、临时题号和获准的附件信息。`match_survey_photos` 是扩展给模型的配对工具，不是网页新增的写入接口。扩展核验提议，只让用户处理歧义项。
- **何时算成功：**通用工具执行时能确认原图交给了工具，并不据此宣称网页业务成功。Survey123 则按题目路径和业务回执分别报告已填、已替换、忙碌、拒绝或结果未知。第一次允许传文件不等于允许覆盖旧照片。

回归入口：[通用原图绑定](../tests/extension/imageSubmission.test.ts)、[Survey123 写入与覆盖](../tests/smoke/survey123Photo.smoke.test.ts)。后一个用例检查“预览 B 时 A 保留；取消没有第二次写入；同意后只发一次带令牌的替换”。

### 3. 网页作者配图 → 模型读题 → 写后复查

这里的图片属于问卷作者，不是聊天附件，也不是填写者的照片答案。模型调用已核实目标上的 `read_form({})` 后，[`splitFormIllustrations`](../extension/sidepanel/services/toolResults.ts) 解析本次回执，在截断或编码文本**之前**分离图片。用户一次决定是否分享本批图文，不逐图勾选。扩展不抓取页面、不根据网址另行下载，也不判断某张图是否“值得”传。

配套服务用 [`checkFormCallIds` 和 `toToolResultOutput`](../server/tools.ts) 把图文绑定到原工具调用，组成一个含图片的工具结果。若模型随后写了故事，侧栏的 `illustratedForms`、`readAvailable` 和 `declareTools` 控制能否再次读取。**初次读完关闭连续读取；同一表单收到有效写入回执后重新开放一次；实际读回最新状态后再次关闭。** 工具清单和执行守卫必须一致，只改一处会造成“网页已经写入，模型却因复查工具不可用而报错”。

`completed`、`partial`、`failed` 都可能需要复查，不代表写入全部成功。只提出写入、拒绝权限、没有派发或写在另一框架，不能解锁原表单。复查要核验同一文档和 `formSessionId`，重新读取页面；有配图时再次询问本批分享许可。不能拿写前快照冒充复查，也不能通过重试写入来复查。

回归入口：[读表边界](../tests/extension/survey123Read.test.ts)、[会话与复查状态](../tests/extension/tabSessions.test.ts)、[浏览器读写读用例](../tests/smoke/survey123Read.smoke.test.ts)。最后一个用例验证实际页面读取两次、写入一次、提交零次，并在第二份结果中收到写后才出现的说明和配图。它使用真实 Chrome、配套服务和模型 SDK，但模型接口和问卷均为本地模拟；这不能代替目标部署上的真实模型识图验收。

## 四、接口契约与关键设计理由

以下均为合成示例。`<…>` 表示省略的字节或运行时值，不是可直接提交的参数。

### 契约 A：模型填编号，网页收原图

通用网页工具在 `inputSchema` 的具名对象字段或图片数组的 `items` 上声明 `"x-webmcp-attachment": "image"`。扩展只改写给模型看的声明：单图参数变为字符串，`enum` 只列本次选中的编号。网页的原始声明不变。仅把字段命名为 `image`、`file` 或 `data` 不会获得文件。下面是同一张照片在调用前后的形状：

```js
// 侧栏发给配套服务的引用；只提交原图时没有像素。
const imageSubmission = {
  mode: "submit",
  files: [{ id: "att_11111111-1111-4111-8111-111111111111", name: "lamp.png" }]
};

// 模型填写的工具参数，与网页最终收到的参数不是同一个对象。
const modelArgs = { evidence: imageSubmission.files[0].id };
const pageArgs = { evidence: { name: "lamp.png", mediaType: "image/png", data: "<原图 Base64>" } };
```

**为什么分两步：**附件编号不是下载地址，也不是授权。扩展只认本次选给网站、仍有本地原图的编号；图片数组还要核对重复项和选择顺序。确认接收网站、工具和文档后，才从原始 `Blob` 生成无 `data:` 前缀的 Base64。网页拿到的是对象，不是浏览器 `File`，也不是扩展代传的 HTTP 文件上传。若选“两者都做”，模型看的仍是副本，网站收的仍是原图。

关闭敏感操作提醒或以前选过“在此聊天中允许”，都不能直接放行带附件参数的调用。“允许直到侧栏关闭”只覆盖已核实的网站来源和工具名；不可逆操作仍须逐次确认。原图可能保留拍摄位置。模型只接收原图调用的执行状态，不接收可能回显原图的网页响应。

### 契约 B：Survey123 一题一图，替换需要第二次明确同意

专用写入不用通用三字段对象。真实题目路径来自表单，宽高来自同一份原图。首个 `apply_answers` 调用的形状如下：

```json
{
  "formSessionId": "demo-session",
  "answers": [{
    "path": "/inspection/overall_photo",
    "value": {
      "kind": "image", "name": "lamp.png", "mediaType": "image/png",
      "width": 800, "height": 600, "data": "<原图 Base64>"
    }
  }]
}
```

| 匹配目标题的网页回执 | 扩展可以做什么 |
| --- | --- |
| 整体 `completed`，该题 `applied` 且 `valid` | 报告该题填写成功；若这是获准替换后的回执，报告替换成功。HTTP 成功、模型声称完成或网页只返回 `{ "ok": true }` 都不够。 |
| `confirmation_required`、`not_modified`、`OVERWRITE_CONFIRMATION_REQUIRED` | 从 `results[0].overwriteConfirmation` 读取 `currentValue`（全部旧文件名）、`proposedValue`（唯一新文件名）、`expiresAt` 和 `token`。告知用户**替换全部，不是追加；新文件失败时旧文件可能已经移除**。只有用户针对这份预览同意后，才可在同一文档、表单及题目上重发同一原图一次。令牌位于 `answers[0].overwriteToken`，与 `path`、`value` 同级，不给模型，也不记入日志。 |
| `IMAGE_NOT_EMPTY_OR_BUSY`、无效或过期的确认、目标变化、回执不足 | 忙碌不弹覆盖确认；失效不退回不带令牌的写入；结果不明时提示查看网页，不自动重试或提交。 |

**为什么不用缩略图凑合：**侧栏最多可保留单张 10 MiB 的原图，但 Survey123 图片写入只接受静态 PNG、JPEG、WebP，每张最多 1 MiB、宽高各不超过 2048 像素。用副本替代会改变用户选中的文件，也会破坏替换预览与文件字节的对应关系。

### 契约 C：表单配图随工具结果返回，不伪装成用户上传

网页在所属节点的 `images[]` 中按页面顺序返回配图。例如第一道题可以没有替代文字：

```json
{
  "formSessionId": "demo-session",
  "questions": [{
    "kind": "question", "path": "/inspection/sign", "label": "图中的标志表示什么？",
    "images": [{ "alt": null, "mediaType": "image/png", "data": "<配图 Base64>" }]
  }]
}
```

传给配套服务时，本例在文字树中留下 `images: [{alt: null, imagePart: 1}]`。图片放在 `toolResponses[].functionResponse.response.formImages`，而不是顶层 `attachments`。对于嵌套的组或重复记录，`ref` 使用含数组索引的完整位置；两个重复实例里的同名题目不会共用同一个引用。

```js
// text 是分离图片后的表单文字；callId 是模型刚发出的那次工具调用编号。
const toolResponses = [{ functionResponse: {
  id: callId, name: "_0_read_form",
  response: {
    result: text,
    formImages: [{ ref: "/questions/0/images/0", mediaType: "image/png", data: "<配图 Base64>" }]
  }
} }];
```

**为什么不能塞进提示词：**Base64 是传输编码，不是让模型阅读的文字。服务端匹配待回答的工具名和调用编号，按 `imagePart` 顺序生成说明和真正的图片部分。能收用户图片的接口不一定能收含图的工具结果：当前支持相应的 Gemini 3 系列、Anthropic，以及使用同一模型的 OpenAI Responses API。设备端或不支持的网关应明确报错，不退化为长文本或虚构的用户消息。

无 `images` 或只有 `{alt}` 的旧回执仍走文字读取。图片项带 `error`、图片损坏、网页明确报告不完整或整批超限时，不返回部分图片冒充完整结果。这条协议限静态 PNG，单图最多 1 MiB、最长边 2048；回执和含图请求分别最多 6 MiB。新用户消息移除之前的像素，保留文字历史。内部为写图片题而查表时只取必要元数据，不因此把表单配图发给模型。

操作步骤、其他附件限制和授权按钮说明见[聊天附件与图片填表指南](./聊天附件与图片填表指南.md)。维护时请保留三条边界：**选择文件不等于同意共享，允许共享不等于同意覆盖，收到写入回执不等于已复查或已提交调查。**
