// ============================================================================
// dsh-capability-bridge —— DSH client 端（浏览器）
// ============================================================================
// 在「插件」页该 bundle 的详情页里渲染配置表单，字段对应 host 端
// lib/index.js 里 export const Config 的 9 个 volatile 字段。
// 渲染机制：host 端 configEditor 暴露 schema → 本 client 用 SettingsFormModel
// 声明字段 → 注册到 plugins.bundle.config slot → 插件管理器在详情页渲染。
// ============================================================================
window.__ModuleLoader__.load({
  id: 'dsh-capability-bridge',
  factory: require => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives/client');
    const {
      SettingsFormModel,
      settingsTextField,
      settingsNumberField,
      SettingsForm,
      SettingsValueField,
      SettingsSecretField,
    } = primitives;

    // -------------------------------------------------------------------------
    // 表单模型：把 host 端 Config 的字段映射为可编辑字段
    // -------------------------------------------------------------------------
    class CapabilityBridgeForm {
      constructor(scope) {
        this.form = new SettingsFormModel(scope, [
          { ...settingsTextField('baseUrl') },
          { ...settingsTextField('apiKey') },
          { ...settingsTextField('model') },
          { ...settingsTextField('fallbackBaseUrl') },
          { ...settingsTextField('fallbackApiKey') },
          { ...settingsTextField('fallbackModel') },
          { ...settingsNumberField('timeoutMs') },
          { ...settingsTextField('maxTokens') },
          { ...settingsTextField('temperature') },
        ]);
        this.state = this.form.bind(() => ({
          ...this.form.shell(),
          baseUrl: this.form.field('baseUrl'),
          apiKey: this.form.field('apiKey'),
          model: this.form.field('model'),
          fallbackBaseUrl: this.form.field('fallbackBaseUrl'),
          fallbackApiKey: this.form.field('fallbackApiKey'),
          fallbackModel: this.form.field('fallbackModel'),
          timeoutMs: this.form.field('timeoutMs'),
          maxTokens: this.form.field('maxTokens'),
          temperature: this.form.field('temperature'),
        }));
      }

      inject() {
        return { hooks: { capabilityBridgeForm: this.state }, ...this.form.actions() };
      }

      dispose() {
        this.form.dispose();
      }
    }

    // -------------------------------------------------------------------------
    // 渲染组件（挂在 plugins.bundle.config slot 上）
    // -------------------------------------------------------------------------
    function CapabilityBridgeSettings(props) {
      const state = props.useCapabilityBridgeForm(value => value);
      if (props.view === 'summary') {
        return React.createElement('span', null, '能力桥接模型配置');
      }
      const disabled = !state.writable || state.saving;
      const labels = {
        unavailable: '配置不可用',
        readOnly: '只读',
        saveFailed: '保存失败',
        save: '保存',
        saving: '保存中…',
        discard: '放弃修改',
      };

      return React.createElement(
        SettingsForm,
        { labels, state, onSave: props.save, onDiscard: props.discard },

        React.createElement(SettingsValueField, {
          id: 'cb-baseUrl',
          label: '主模型 API 地址',
          text: state.baseUrl.text,
          overridden: state.baseUrl.overridden,
          disabled,
          onEdit: v => props.edit('baseUrl', v),
          onReset: () => props.resetField('baseUrl'),
          placeholder: 'https://api.example.com/v1',
          hint: '主模型 OpenAI 兼容接口基地址（含 /v1）',
        }),

        React.createElement(SettingsSecretField, {
          id: 'cb-apiKey',
          label: '主模型 API Key',
          configured: state.apiKey.overridden,
          stateLabel: state.apiKey.overridden ? '已配置' : '未配置',
          text: state.apiKey.text,
          disabled,
          onEdit: v => props.edit('apiKey', v),
          hint: '已保存的密钥不回显；输入新值覆盖，留空不修改',
        }),

        React.createElement(SettingsValueField, {
          id: 'cb-model',
          label: '主模型名称',
          text: state.model.text,
          overridden: state.model.overridden,
          disabled,
          onEdit: v => props.edit('model', v),
          onReset: () => props.resetField('model'),
          placeholder: 'deepseek-flash',
          hint: '主模型 model id（必填）',
        }),

        React.createElement(SettingsValueField, {
          id: 'cb-fallbackBaseUrl',
          label: '兜底 API 地址',
          text: state.fallbackBaseUrl.text,
          overridden: state.fallbackBaseUrl.overridden,
          disabled,
          onEdit: v => props.edit('fallbackBaseUrl', v),
          onReset: () => props.resetField('fallbackBaseUrl'),
          placeholder: 'https://api.example.com/v1',
          hint: '兜底模型 OpenAI 兼容接口基地址，留空不启用兜底',
        }),

        React.createElement(SettingsSecretField, {
          id: 'cb-fallbackApiKey',
          label: '兜底 API Key',
          configured: state.fallbackApiKey.overridden,
          stateLabel: state.fallbackApiKey.overridden ? '已配置' : '未配置',
          text: state.fallbackApiKey.text,
          disabled,
          onEdit: v => props.edit('fallbackApiKey', v),
          hint: '兜底密钥，留空不修改',
        }),

        React.createElement(SettingsValueField, {
          id: 'cb-fallbackModel',
          label: '兜底模型名称',
          text: state.fallbackModel.text,
          overridden: state.fallbackModel.overridden,
          disabled,
          onEdit: v => props.edit('fallbackModel', v),
          onReset: () => props.resetField('fallbackModel'),
          placeholder: 'gemini-2.5-flash',
          hint: '兜底模型 model id，留空不启用兜底',
        }),

        React.createElement(SettingsValueField, {
          id: 'cb-timeoutMs',
          label: '超时（毫秒）',
          numeric: true,
          text: state.timeoutMs.text,
          overridden: state.timeoutMs.overridden,
          disabled,
          onEdit: v => props.edit('timeoutMs', v),
          onReset: () => props.resetField('timeoutMs'),
          placeholder: '120000',
          hint: '单次请求超时（毫秒），默认 120000',
        }),

        React.createElement(SettingsValueField, {
          id: 'cb-maxTokens',
          label: '最大 token',
          text: state.maxTokens.text,
          overridden: state.maxTokens.overridden,
          disabled,
          onEdit: v => props.edit('maxTokens', v),
          onReset: () => props.resetField('maxTokens'),
          placeholder: '留空使用服务端默认',
          hint: '最大生成 token（可选）',
        }),

        React.createElement(SettingsValueField, {
          id: 'cb-temperature',
          label: '温度',
          text: state.temperature.text,
          overridden: state.temperature.overridden,
          disabled,
          onEdit: v => props.edit('temperature', v),
          onReset: () => props.resetField('temperature'),
          placeholder: '留空不发送该参数',
          hint: '采样温度（可选，部分推理模型不支持）',
        }),
      );
    }

    const inject = ['slots', 'configForms'];

    function apply(ctx) {
      const scope = ctx.configForms.get('dsh-capability-bridge');
      const form = new CapabilityBridgeForm(scope);
      ctx.effect(() => () => { form.dispose(); }, 'dsh-capability-bridge: settings form');
      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: 'dsh-capability-bridge',
        inject: () => form.inject(),
      }, CapabilityBridgeSettings));
    }

    exports.inject = inject;
    exports.apply = apply;
    return module.exports;
  },
});
