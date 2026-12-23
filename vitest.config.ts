/**
 * Vitest 单元/集成测试配置。
 *
 * 默认 Node 环境；测试数据库与外部服务由测试用例自行决定是否启用。
 */

import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
  },
})
