// Scenarios rendered by `orca plugin check` (isolated from real disk state via __test_isolated).
import { defineCheck } from 'orca/testing'

export default defineCheck({
  fresh_apivale: {
    storage: {
      __test_isolated: true
    }
  },
  activated_apivale: {
    storage: {
      __test_isolated: true,
      gateway_state: {
        provider: 'apivale',
        model: 'deepseek-v4.1-flash',
        injectOnLaunch: true,
        syncedAgents: true
      }
    },
    secrets: {
      api_key_apivale: 'sk-apivale-demo-1234567890'
    }
  },
  quota_warning: {
    storage: {
      __test_isolated: true,
      gateway_state: {
        provider: 'apivale',
        model: 'qwen3.8-max',
        quotaExhausted: true
      }
    },
    secrets: {
      api_key_apivale: 'sk-apivale-demo-1234567890'
    }
  },
  custom_provider: {
    storage: {
      __test_isolated: true,
      gateway_state: {
        provider: 'custom',
        model: 'my-custom-model',
        customOpenaiBaseUrl: 'https://api.example.com/v1',
        customAnthropicBaseUrl: ''
      }
    }
  }
})
