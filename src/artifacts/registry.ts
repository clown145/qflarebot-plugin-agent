/**
 * Xiaoman Artifact Engine V1.0 — Provider 注册中心 (`ArtifactRegistry`)
 */
import { isArtifactFormat } from './security.js'
import type { ArtifactFormat, ArtifactProvider } from './types.js'

export class ArtifactRegistry {
  private readonly providers = new Map<ArtifactFormat, ArtifactProvider<ArtifactFormat>>()

  register<F extends ArtifactFormat>(provider: ArtifactProvider<F>): this {
    this.providers.set(
      provider.format,
      provider as unknown as ArtifactProvider<ArtifactFormat>,
    )
    return this
  }

  get<F extends ArtifactFormat>(format: F): ArtifactProvider<F> | undefined {
    return this.providers.get(format) as ArtifactProvider<F> | undefined
  }

  require<F extends ArtifactFormat>(format: F): ArtifactProvider<F> {
    if (!isArtifactFormat(format)) {
      throw new Error(`不支持的文件格式：${String(format)}`)
    }
    const provider = this.get(format)
    if (!provider) {
      throw new Error(`格式 "${format}" 的 ArtifactProvider 尚未注册`)
    }
    return provider
  }

  has(format: ArtifactFormat): boolean {
    return this.providers.has(format)
  }

  formats(): ArtifactFormat[] {
    return [...this.providers.keys()].sort()
  }
}
