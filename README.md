# Xiaoxin Enterprise Assistant

Xiaoxin 是一个面向企业内部协作的智能助理示例项目：通过企业微信机器人接收消息，把客户、联系人、商机、项目、任务和确认流程串到同一个工作台，并支持可配置的 CRM 后端。

> 本仓库只包含脱敏后的代码与示例配置，不包含生产数据、数据库、日志、截图或公司内部资料。

## 功能

- 企业微信机器人消息接入与意图路由
- 客户、联系人、商机和项目工作台
- 项目看板：桌面三列 / 移动端单列卡片，支持项目详情、多条识别内容、全员编辑和审计
- 商机接入、项目编号预分配及商机转项目
- 任务派发、跟进计划、确认中心和通知中心
- 基于岗位与对象范围的权限控制
- 商务岗位全权限模式与审批绕过配置
- 可选的 LLM 语义理解，不配置时仍可使用规则模式
- Web 与移动端双端 UI

## 技术栈

- Node.js（ESM）
- Vue 3 + Vite（工作台 UI）
- Twenty CRM（可替换为兼容的 REST/GraphQL 后端）
- SQLite（运行时本地数据，默认不进入 Git）
- 企业微信机器人 / 可选 LLM Provider

## 目录

```text
.
├── api/                 # HTTP API 与会话入口
├── config/              # 字段、阶段等示例配置
├── src/                 # 核心业务、Agent、权限、CRM 适配
├── ui/                  # Vue 工作台前端源码
├── web/                 # Web 静态入口与资源
├── worker/              # 后台任务与通知 worker
├── package.json
└── .env.example         # 环境变量模板
```

## 本地运行

要求 Node.js 22 或更高版本。

```bash
npm install
cp .env.example .env
# 按 .env 注释填写本地配置
npm start
```

默认 HTTP 端口由 `PORT` 控制，示例为 `8080`。

### 构建工作台 UI

```bash
cd ui
npm install
npm run build
```

构建产物会生成到 `web/v2-build/`，该目录也被 `.gitignore` 排除，部署时自行构建。

## 配置说明

所有敏感值都通过环境变量注入，不要提交 `.env`：

- `WECOM_BOT_ID` / `WECOM_BOT_SECRET`：企业微信机器人凭证
- `TWENTY_BASE_URL` / `TWENTY_EMAIL` / `TWENTY_PASSWORD` / `TWENTY_API_KEY`：CRM 连接信息
- `LLM_PROVIDER` / `LLM_API_KEY` / `LLM_BASE_URL`：可选 LLM 配置
- `WORKBENCH_PUBLIC_URL`：工作台公网地址

示例值均为占位符，请勿直接用于生产。

## 数据与安全

- `data/`、`*.db`、`.env`、`tmp/`、`output/`、日志和截图都不进入仓库；
- 仓库内人员、客户、邮箱、企微 ID、服务器地址和演示账号均已脱敏；
- 权限规则仅是示例实现，接入真实组织前请按自己的组织架构和合规要求重新审核；
- 生产环境请使用独立的密钥管理、数据库备份和最小权限账号。

## 说明

仓库中的业务名称、人员名称和连接信息为通用示例，只用于演示系统结构和交互流程。接入真实业务前，请替换 `src/core/identity/catalog.js`、环境变量和 CRM 配置中的示例值。
