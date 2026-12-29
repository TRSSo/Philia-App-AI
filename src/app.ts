import path from "node:path"
import { App } from "philia/plugin"
import * as Philia from "philia/project/project/philia.js"
import { renderCreateWizard, renderSettingsMenu } from "philia/project/schema/tui.js"
import { type AIConfig, buildAppConfigSchema } from "./config.js"
import { createAiManagerHandles } from "./rpc/manager-api.js"
import { AiRuntime, setActiveAiRuntime } from "./runtime.js"

export type { AIConfig }

export class Project extends App.Project {
  declare config: AIConfig
  readonly runtime: AiRuntime

  constructor(config: AIConfig) {
    super(config, path.join(import.meta.dirname, "app"))
    const dataDir =
      config.dataDir || path.resolve(process.cwd(), "data", config.name || "Philia-App-AI")
    this.runtime = new AiRuntime({
      dataDir,
      aiConfig: config.ai,
      getImplContexts: () => [...this.ctx_map.values()],
    })
    this.runtime.security.bindNoticePublisher(this.manager.notice)
    this.manager.registerHandles(createAiManagerHandles(this.runtime))
    setActiveAiRuntime(this.runtime)
  }

  static override getConfigSchema(
    name = "Philia-App-AI",
  ): ReturnType<typeof App.Project.getConfigSchema> {
    return buildAppConfigSchema(name) as unknown as ReturnType<typeof App.Project.getConfigSchema>
  }

  static override async createConfig(name = "Philia-App-AI"): Promise<AIConfig> {
    return renderCreateWizard<AIConfig>(Project.getConfigSchema(name), {
      resolveSource: Philia.Project.resolveDynamicSource,
      initialValues: {
        name,
        plugin: name,
      },
    })
  }

  static async editConfig(config: AIConfig): Promise<AIConfig> {
    return (
      (await renderSettingsMenu<AIConfig>(
        Project.getConfigSchema(config.name || "Philia-App-AI"),
        config,
        {
          resolveSource: Philia.Project.resolveDynamicSource,
        },
      )) ?? config
    )
  }

  override async start(): Promise<void> {
    setActiveAiRuntime(this.runtime)
    await super.start()
  }

  override async stop(): Promise<void> {
    try {
      await this.runtime.close()
    } finally {
      if (this.runtime) setActiveAiRuntime(undefined)
      await super.stop()
    }
  }
}

export default Project
