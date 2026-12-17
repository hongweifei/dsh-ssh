/**
 * The client bundle of the plugin.
 *
 * The Harness loads client modules as single bundles through its own module
 * loader, so the client code is bundled here. The sources live in
 * `src/client/`; `scripts/build-client.mjs` regenerates this file.
 */
window.__ModuleLoader__.load({
  id: 'dsh-ssh',
  factory: (require) => {
    const react = require('react')
    const module = { exports: {} }
    const exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    var __dshSshClient = (() => {
  var __defProp = Object.defineProperty;
  var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  var __export = (target, all) => {
    for (var name in all)
      __defProp(target, name, { get: all[name], enumerable: true });
  };
  var __copyProps = (to, from, except, desc) => {
    if (from && typeof from === "object" || typeof from === "function") {
      for (let key of __getOwnPropNames(from))
        if (!__hasOwnProp.call(to, key) && key !== except)
          __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
    }
    return to;
  };
  var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

  // src/client/entry.js
  var entry_exports = {};
  __export(entry_exports, {
    install: () => install
  });

  // src/client/css.js
  var CSS = `
.dssRoot{display:flex;flex-direction:column;min-height:0;height:100%;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px}
.dssRoot:focus-visible{outline:none}
/* The settings page is a flex child of the root column, so it needs to be
   allowed to use the full width instead of being squeezed by its content. */
.dssSet{display:flex;flex-direction:column;gap:14px;width:100%;max-width:820px;color:var(--dsw-alias-label-primary)}

/* ---------- shared controls ---------- */
.dssField{display:flex;flex-direction:column;gap:4px;min-width:0}
.dssField>.dssInput{width:100%}
.dssField>.dssSeg{align-self:flex-start}
.dssLabel{font-size:12px;color:var(--dsw-alias-state-idle-primary);display:flex;align-items:center;gap:6px;width:100%}
.dssInput{font:inherit;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:.5px solid var(--dsw-alias-border-l2);border-radius:6px;padding:5px 8px;min-width:0;width:100%}
.dssInput::placeholder{color:var(--dsw-alias-state-idle-primary)}
.dssInput:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dssInput[aria-invalid=true]{border-color:var(--dsw-alias-state-error-primary)}
.dssHint{font-size:12px;color:var(--dsw-alias-state-idle-primary);margin:0}
.dssError{font-size:12px;color:var(--dsw-alias-state-error-primary);margin:0}
.dssOk{font-size:12px;color:var(--dsw-alias-state-success-primary);margin:0}

/* segmented control: the native select is replaced by buttons, so the option
   list is drawn by the page and follows the theme in every browser */
.dssSeg{display:inline-flex;gap:2px;padding:2px;border-radius:8px;background:var(--dsw-alias-bg-layer-1);border:.5px solid var(--dsw-alias-border-l2);flex-wrap:wrap}
.dssSegBtn{font:inherit;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);background:transparent;border:.5px solid transparent;border-radius:6px;padding:3px 9px;cursor:pointer;white-space:nowrap}
.dssSegBtn:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2)}
.dssSegBtn[aria-pressed=true]{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-overlay);border-color:var(--dsw-alias-brand-primary)}
.dssSegBtn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}

/* buttons */
.dssBtn{font:inherit;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:.5px solid var(--dsw-alias-border-l2);border-radius:6px;padding:4px 11px;cursor:pointer;white-space:nowrap}
.dssBtn:hover{background:var(--dsw-alias-bg-layer-2)}
.dssBtn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dssBtn:disabled{color:var(--dsw-alias-state-idle-primary);cursor:default;background:transparent}
.dssBtnPrimary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}
.dssBtnPrimary:hover{background:var(--dsw-alias-brand-primary);opacity:.9}
.dssBtnDanger{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-border-l2)}
.dssBtnDanger:hover{background:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-bg-base)}

/* ---------- settings page ---------- */
.dssSetHead{display:flex;flex-direction:column;gap:6px}
.dssSetTitle{margin:0;font-size:18px;font-weight:600;line-height:24px}
.dssSetIntro{margin:0;font-size:13px;color:var(--dsw-alias-state-idle-primary);line-height:20px}
.dssSetList{display:flex;flex-direction:column;gap:10px;margin:0;padding:0;list-style:none}
.dssHost{border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);overflow:hidden}
.dssHost[data-invalid=true]{border-color:var(--dsw-alias-state-error-primary)}
.dssHostHead{display:flex;align-items:center;gap:10px;padding:9px 12px;width:100%;background:transparent;border:0;color:inherit;font:inherit;text-align:left;cursor:pointer}
.dssHostHead:hover{background:var(--dsw-alias-bg-layer-2)}
.dssHostHead:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.dssHostTitle{font-weight:600;flex:none;max-width:40%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dssHostMeta{color:var(--dsw-alias-state-idle-primary);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0}
.dssHostTags{display:flex;gap:6px;align-items:center;flex:none}
.dssTag{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border-radius:999px;padding:1px 8px;white-space:nowrap}
.dssTag[data-tone=ok]{color:var(--dsw-alias-state-success-primary)}
.dssTag[data-tone=warn]{color:var(--dsw-alias-state-warn-primary)}
.dssTag[data-tone=error]{color:var(--dsw-alias-state-error-primary)}
.dssCaret{flex:none;color:var(--dsw-alias-state-idle-primary);transition:transform .15s ease}
.dssCaret[data-open=true]{transform:rotate(90deg)}
.dssHostBody{display:flex;flex-direction:column;gap:12px;padding:2px 12px 12px;border-top:.5px solid var(--dsw-alias-border-l2)}
.dssGroup{display:flex;flex-direction:column;gap:8px}
.dssGroupTitle{font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary);display:flex;align-items:center;gap:8px}
.dssGroupTitle::after{content:"";flex:1;height:.5px;background:var(--dsw-alias-border-l1)}
.dssGrid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.dssGridOne{grid-template-columns:minmax(0,1fr)}
.dssFoot{display:flex;align-items:center;gap:10px;flex-wrap:wrap;position:sticky;bottom:0;background:var(--dsw-alias-bg-base);padding:8px 0}
.dssFootNote{font-size:12px;color:var(--dsw-alias-state-idle-primary)}
.dssEmpty{display:flex;flex-direction:column;gap:10px;align-items:flex-start;border:.5px dashed var(--dsw-alias-border-l2);border-radius:10px;padding:18px}
.dssEmptyTitle{font-weight:600}
.dssCode{font-family:ui-monospace,SFMono-Regular,"JetBrainsMono Nerd Font",Menlo,Consolas,monospace;font-size:12px;background:var(--dsw-alias-bg-layer-1);border:.5px solid var(--dsw-alias-border-l2);border-radius:6px;padding:8px 10px;white-space:pre-wrap;overflow:auto;color:var(--dsw-alias-label-primary);width:100%}

/* ---------- terminal page ---------- */
.dssTerm{position:relative;display:flex;flex-direction:column;min-height:0;height:100%}
.dssTermBar{display:flex;align-items:center;gap:8px;padding:6px 10px;border-bottom:.5px solid var(--dsw-alias-border-l2);flex:none;flex-wrap:wrap}
.dssDot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-idle-primary);flex:none}
.dssDot[data-state=live]{background:var(--dsw-alias-state-success-primary)}
.dssDot[data-state=closed]{background:var(--dsw-alias-state-error-primary)}
.dssTermCount{font-size:12px;color:var(--dsw-alias-state-idle-primary)}
.dssTermBody{min-height:0;flex:1;overflow:auto;padding:8px 10px 16px;font-family:ui-monospace,SFMono-Regular,"JetBrainsMono Nerd Font",Menlo,Consolas,monospace;font-size:12px;line-height:18px}
.dssLine{margin:0;display:flex;gap:6px;align-items:baseline}
.dssDropped{margin:0 0 6px;color:var(--dsw-alias-state-idle-primary);font-style:italic}
/* A fixed narrow clock column, present on every row, so a command line and the
   output beneath it begin at the same place. */
.dssTime{color:var(--dsw-alias-state-idle-primary);flex:none;font-variant-numeric:tabular-nums;width:60px;text-align:right}
.dssTermHost{display:inline-block;max-width:132px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:bottom;margin-right:6px;font-weight:600;color:var(--dsw-alias-brand-primary,var(--dsw-alias-label-primary))}
/* Output wraps inside this column. The host opens the command line it belongs
   to instead of holding a column, which leaves the width to the output. */
.dssBody{flex:1;min-width:0;white-space:pre-wrap;overflow-wrap:anywhere}
.dssCmd,.dssOut,.dssErr,.dssExit,.dssNote{white-space:pre-wrap;overflow-wrap:anywhere}
.dssCmd{color:var(--dsw-alias-label-primary);font-weight:600}
.dssOut{color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary))}
.dssErr{color:var(--dsw-alias-state-error-primary,var(--dsw-alias-label-primary))}
.dssExit{color:var(--dsw-alias-state-idle-primary)}
.dssExit[data-ok=false]{color:var(--dsw-alias-state-error-primary,var(--dsw-alias-label-primary))}
.dssExit[data-ok=true]{color:var(--dsw-alias-state-success-primary,var(--dsw-alias-label-secondary))}
/* A search hit is the one place the accent colour is painted behind text, so a
   match inside a long line is findable without reading the whole line. */
.dssMark{background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base);border-radius:2px;padding:0 1px}
.dssTermEmpty{display:flex;flex-direction:column;align-items:flex-start;gap:10px;color:var(--dsw-alias-state-idle-primary)}
.dssTermEmptyText{margin:0;white-space:pre-wrap}
.dssNote{color:var(--dsw-alias-state-warn-primary,var(--dsw-alias-state-idle-primary));font-style:italic}
.dssTermTools{display:flex;align-items:center;gap:6px;margin-left:auto;flex-wrap:wrap}
.dssJump{position:absolute;bottom:12px;left:50%;transform:translateX(-50%);z-index:2}
`;

  // src/client/jsx.js
  function jsx(type, props, key) {
    const { children, ...rest } = props ?? {};
    const element = { $$typeof: /* @__PURE__ */ Symbol.for("react.element"), type, key: key ?? null, ref: null, props: rest };
    if (children !== void 0) element.props.children = children;
    return element;
  }
  function jsxs(type, props, key) {
    const { children, ...rest } = props ?? {};
    const list = Array.isArray(children) ? children : children === void 0 ? [] : [children];
    const keyed = list.map((child, index) => {
      if (child === null || child === void 0 || typeof child !== "object") return child;
      if (child.key !== null && child.key !== void 0) return child;
      return { ...child, key: `${type}-${index}` };
    });
    return { $$typeof: /* @__PURE__ */ Symbol.for("react.element"), type, key: key ?? null, ref: null, props: { ...rest, children: keyed } };
  }

  // src/client/shared.js
  var factory = null;
  function setJsxFactory(jsxFactory) {
    factory = jsxFactory;
  }
  function jsxOf(props) {
    const resolved = props?.jsx ?? factory;
    if (typeof resolved !== "function") {
      throw new Error("dsh-ssh client: the JSX factory was not provided");
    }
    return resolved;
  }
  function TextField(props) {
    const jsx2 = jsxOf(props);
    return jsx2("label", {
      className: "dssField",
      children: [
        jsx2("span", { className: "dssLabel", children: props.label }),
        jsx2("input", {
          className: "dssInput",
          type: props.type ?? "text",
          value: props.value ?? "",
          placeholder: props.placeholder ?? "",
          "aria-invalid": props.invalid === true ? "true" : void 0,
          onChange: (event) => props.onChange(event.target.value)
        }),
        props.hint === void 0 ? null : jsx2("span", { className: "dssHint", children: props.hint })
      ]
    });
  }
  function Segmented(props) {
    const jsx2 = jsxOf(props);
    return jsx2("div", {
      className: "dssSeg",
      role: "group",
      "aria-label": props.label,
      children: props.options.map(
        (option) => jsx2("button", {
          key: option.value,
          type: "button",
          className: "dssSegBtn",
          "aria-pressed": option.value === props.value ? "true" : "false",
          title: option.title,
          onClick: () => props.onChange(option.value),
          children: option.label
        })
      )
    });
  }
  function Button(props) {
    const jsx2 = jsxOf(props);
    const className = [
      "dssBtn",
      props.variant === "primary" ? "dssBtnPrimary" : "",
      props.variant === "danger" ? "dssBtnDanger" : ""
    ].filter(Boolean).join(" ");
    return jsx2("button", {
      type: "button",
      className,
      disabled: props.disabled === true,
      onClick: props.onClick,
      title: props.title,
      children: props.children
    });
  }
  function Tag(props) {
    const jsx2 = jsxOf(props);
    return jsx2("span", { className: "dssTag", "data-tone": props.tone, children: props.children });
  }
  function Caret(props) {
    const jsx2 = jsxOf(props);
    return jsx2("svg", {
      className: "dssCaret",
      "data-open": props.open === true ? "true" : "false",
      width: 12,
      height: 12,
      viewBox: "0 0 16 16",
      fill: "none",
      "aria-hidden": "true",
      children: jsx2("path", {
        d: "M6 3.5 10.5 8 6 12.5",
        stroke: "currentColor",
        strokeWidth: 1.6,
        strokeLinecap: "round",
        strokeLinejoin: "round"
      })
    });
  }
  function Group(props) {
    const jsx2 = jsxOf(props);
    return jsx2("section", {
      className: "dssGroup",
      children: [
        jsx2("h4", { className: "dssGroupTitle", children: props.title }),
        jsx2("div", { className: "dssGrid", children: props.children })
      ]
    });
  }

  // src/client/settings/settings.js
  var AUTH_OPTIONS = [
    { value: "agent", label: "\u81EA\u52A8", title: "\u4EA4\u7ED9 OpenSSH\uFF1Assh-agent\u3001~/.ssh/config \u4E0E\u9ED8\u8BA4\u5BC6\u94A5" },
    { value: "key", label: "\u79C1\u94A5", title: "\u4F7F\u7528\u6307\u5B9A\u7684\u79C1\u94A5\u6587\u4EF6" },
    { value: "password", label: "\u5BC6\u7801", title: "\u4F7F\u7528\u5BC6\u7801\u6216\u79C1\u94A5\u53E3\u4EE4" }
  ];
  var OS_OPTIONS = [
    { value: "auto", label: "\u81EA\u52A8\u68C0\u6D4B", title: "\u9996\u6B21\u8FDE\u63A5\u65F6\u63A2\u6D4B\u4E00\u6B21" },
    { value: "linux", label: "Linux", title: "POSIX shell" },
    { value: "macos", label: "macOS", title: "POSIX shell" },
    { value: "windows", label: "Windows", title: "cmd.exe" }
  ];
  var SECRET_OPTIONS = [
    { value: "inline", label: "\u76F4\u63A5\u586B", title: "\u660E\u6587\u4FDD\u5B58\u5728 profile \u7684 cordis.patch.yml" },
    { value: "env", label: "\u73AF\u5883\u53D8\u91CF", title: "\u4ECE\u73AF\u5883\u53D8\u91CF\u8BFB\u53D6\u53E3\u4EE4" },
    { value: "file", label: "\u5BC6\u7801\u6587\u4EF6", title: "\u4ECE 0600 \u6743\u9650\u7684\u6587\u4EF6\u8BFB\u53D6\u53E3\u4EE4" }
  ];
  function emptyHost() {
    return {
      name: "",
      host: "",
      port: 22,
      username: "",
      auth: "agent",
      os: "auto",
      identityFile: "",
      password: "",
      passwordEnv: "",
      passwordFile: ""
    };
  }
  var HOST_FIELDS = Object.keys(emptyHost());
  function hostRow(host) {
    const row = emptyHost();
    for (const field of HOST_FIELDS) {
      if (host[field] !== void 0 && host[field] !== null) row[field] = host[field];
    }
    return row;
  }
  function validateHost(row) {
    const problems = [];
    const name = row.name.trim();
    if (name === "") problems.push("\u7F3A\u5C11\u522B\u540D");
    else if (/\s/.test(name)) {
      problems.push("\u522B\u540D\u4E0D\u80FD\u5305\u542B\u7A7A\u767D\u5B57\u7B26");
    }
    const port = Number(row.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push("\u7AEF\u53E3\u9700\u5728 1\u201365535 \u4E4B\u95F4");
    if (row.auth === "key" && row.identityFile.trim() === "") problems.push("\u79C1\u94A5\u65B9\u5F0F\u9700\u8981\u586B\u5199\u79C1\u94A5\u8DEF\u5F84");
    if (row.auth === "password") {
      const hasInline = row.password !== "" && row.password !== void 0;
      const hasEnv = row.passwordEnv.trim() !== "";
      const hasFile = row.passwordFile.trim() !== "";
      if (!hasInline && !hasEnv && !hasFile) problems.push("\u5BC6\u7801\u65B9\u5F0F\u9700\u8981\u586B\u5199\u5BC6\u7801\u3001\u73AF\u5883\u53D8\u91CF\u540D\u6216\u5BC6\u7801\u6587\u4EF6\u8DEF\u5F84");
    }
    return problems;
  }
  function secretSource(row) {
    if (row.password !== "" && row.password !== void 0) return "inline";
    if (row.passwordEnv.trim() !== "") return "env";
    if (row.passwordFile.trim() !== "") return "file";
    return "inline";
  }
  function hostSummary(row) {
    const address = row.host.trim() === "" ? row.name.trim() : row.host.trim();
    const user = row.username.trim() === "" ? "" : `${row.username.trim()}@`;
    return `${user}${address}:${row.port}`;
  }
  function createSettingsPage(jsx2, jsxs2, react) {
    function HostCard(props) {
      const { row, index, state, actions } = props;
      const problems = validateHost(row);
      const open = state.open.includes(index);
      const source = secretSource(row);
      const edit = (field) => (value) => actions.edit(index, field, value);
      const setSecretSource = (next) => {
        if (next === "inline") actions.edit(index, "passwordEnv", "");
        if (next === "env") {
          actions.edit(index, "password", "");
          actions.edit(index, "passwordFile", "");
        }
        if (next === "file") {
          actions.edit(index, "password", "");
          actions.edit(index, "passwordEnv", "");
        }
      };
      return jsxs2("li", {
        className: "dssHost",
        "data-invalid": problems.length > 0 ? "true" : void 0,
        children: [
          jsxs2("button", {
            type: "button",
            className: "dssHostHead",
            "aria-expanded": open ? "true" : "false",
            onClick: () => actions.toggle(index),
            children: [
              jsx2(Caret, { jsx: jsx2, open }),
              jsx2("span", { className: "dssHostTitle", children: row.name.trim() === "" ? "\u672A\u547D\u540D\u4E3B\u673A" : row.name.trim() }),
              jsx2("span", { className: "dssHostMeta", children: hostSummary(row) }),
              jsxs2("span", {
                className: "dssHostTags",
                children: [
                  jsx2(Tag, { jsx: jsx2, tone: "ok", children: row.auth === "key" ? "\u79C1\u94A5" : row.auth === "password" ? "\u5BC6\u7801" : "\u81EA\u52A8" }),
                  jsx2(Tag, {
                    jsx: jsx2,
                    tone: row.os === "auto" ? void 0 : "ok",
                    children: row.os === "auto" ? "\u7CFB\u7EDF\u81EA\u52A8\u68C0\u6D4B" : row.os === "windows" ? "Windows" : row.os === "macos" ? "macOS" : "Linux"
                  }),
                  problems.length > 0 ? jsx2(Tag, { jsx: jsx2, tone: "error", children: `${problems.length} \u9879\u5F85\u8865` }) : null
                ]
              })
            ]
          }),
          open ? jsxs2("div", {
            className: "dssHostBody",
            children: [
              jsx2(Group, {
                jsx: jsx2,
                title: "\u8FDE\u63A5",
                children: [
                  jsx2(TextField, {
                    jsx: jsx2,
                    label: "\u522B\u540D",
                    value: row.name,
                    placeholder: "prod",
                    hint: "\u5DE5\u5177\u8C03\u7528\u65F6\u7528\u5B83\u6307\u5B9A\u4E3B\u673A\uFF0C\u540C\u4E00\u914D\u7F6E\u5185\u552F\u4E00",
                    invalid: row.name.trim() === "",
                    onChange: edit("name")
                  }),
                  jsx2(TextField, {
                    jsx: jsx2,
                    label: "\u5730\u5740",
                    value: row.host,
                    placeholder: "example.com",
                    hint: "\u7559\u7A7A\u5219\u7528\u522B\u540D\u672C\u8EAB",
                    onChange: edit("host")
                  }),
                  jsx2(TextField, {
                    jsx: jsx2,
                    label: "\u7AEF\u53E3",
                    type: "number",
                    value: row.port,
                    invalid: !Number.isInteger(Number(row.port)) || Number(row.port) < 1 || Number(row.port) > 65535,
                    onChange: edit("port")
                  }),
                  jsx2(TextField, {
                    jsx: jsx2,
                    label: "\u767B\u5F55\u7528\u6237",
                    value: row.username,
                    placeholder: "root",
                    onChange: edit("username")
                  }),
                  jsx2("div", {
                    className: "dssField",
                    children: [
                      jsx2("span", { className: "dssLabel", children: "\u7CFB\u7EDF\u7C7B\u578B" }),
                      jsx2(Segmented, {
                        jsx: jsx2,
                        label: "\u7CFB\u7EDF\u7C7B\u578B",
                        value: row.os,
                        options: OS_OPTIONS,
                        onChange: edit("os")
                      })
                    ]
                  })
                ]
              }),
              jsx2(Group, {
                jsx: jsx2,
                title: "\u8BA4\u8BC1",
                children: [
                  jsx2("div", {
                    className: "dssField",
                    children: [
                      jsx2("span", { className: "dssLabel", children: "\u65B9\u5F0F" }),
                      jsx2(Segmented, {
                        jsx: jsx2,
                        label: "\u8BA4\u8BC1\u65B9\u5F0F",
                        value: row.auth,
                        options: AUTH_OPTIONS,
                        onChange: edit("auth")
                      })
                    ]
                  }),
                  row.auth === "key" ? jsx2(TextField, {
                    jsx: jsx2,
                    label: "\u79C1\u94A5\u8DEF\u5F84",
                    value: row.identityFile,
                    placeholder: "~/.ssh/id_ed25519",
                    hint: "\u53EA\u5BF9\u8BE5\u4E3B\u673A\u4F7F\u7528\u8FD9\u628A\u5BC6\u94A5",
                    onChange: edit("identityFile")
                  }) : null,
                  row.auth === "password" ? jsxs2("div", {
                    className: "dssField",
                    children: [
                      jsx2("span", { className: "dssLabel", children: "\u53E3\u4EE4\u6765\u6E90" }),
                      jsx2(Segmented, {
                        jsx: jsx2,
                        label: "\u53E3\u4EE4\u6765\u6E90",
                        value: source,
                        options: SECRET_OPTIONS,
                        onChange: setSecretSource
                      }),
                      source === "inline" ? jsx2(TextField, {
                        jsx: jsx2,
                        label: "\u5BC6\u7801",
                        type: "password",
                        value: row.password,
                        hint: "\u660E\u6587\u4FDD\u5B58\u5728 cordis.patch.yml",
                        onChange: edit("password")
                      }) : null,
                      source === "env" ? jsx2(TextField, {
                        jsx: jsx2,
                        label: "\u73AF\u5883\u53D8\u91CF\u540D",
                        value: row.passwordEnv,
                        placeholder: "DSH_SSH_PROD_PASSWORD",
                        hint: "\u8BE5\u53D8\u91CF\u987B\u5B58\u5728\u4E8E dsh web \u8FDB\u7A0B\u7684\u73AF\u5883\u4E2D",
                        onChange: edit("passwordEnv")
                      }) : null,
                      source === "file" ? jsx2(TextField, {
                        jsx: jsx2,
                        label: "\u5BC6\u7801\u6587\u4EF6",
                        value: row.passwordFile,
                        placeholder: "~/.ssh/prod.pass",
                        hint: "\u6587\u4EF6\u6743\u9650\u5EFA\u8BAE 0600",
                        onChange: edit("passwordFile")
                      }) : null
                    ]
                  }) : null
                ]
              }),
              problems.length > 0 ? jsx2("p", { className: "dssError", children: problems.join("\uFF1B") }) : null,
              jsxs2("div", {
                className: "dssFoot",
                children: [
                  jsx2(Button, {
                    jsx: jsx2,
                    variant: "primary",
                    disabled: state.saving || problems.length > 0,
                    onClick: () => void actions.save(index),
                    children: state.savedIndex === index ? "\u5DF2\u4FDD\u5B58" : "\u4FDD\u5B58\u8FD9\u53F0\u4E3B\u673A"
                  }),
                  jsx2(Button, {
                    jsx: jsx2,
                    variant: "danger",
                    disabled: state.saving,
                    onClick: () => void actions.remove(index),
                    children: "\u5220\u9664"
                  }),
                  jsx2("span", {
                    className: "dssFootNote",
                    children: state.message === "" ? "\u4FDD\u5B58\u540E\u7ACB\u5373\u751F\u6548\uFF0C\u65E0\u9700\u91CD\u542F" : state.message
                  })
                ]
              })
            ]
          }) : null
        ]
      });
    }
    return function SshHostsSettings({ load, save, initial }) {
      const [state, setState] = react.useState(
        initial === void 0 ? {
          status: "loading",
          rows: [],
          revision: void 0,
          open: [],
          saving: false,
          savedIndex: -1,
          message: "",
          error: ""
        } : {
          status: "ready",
          rows: initial.hosts.map(hostRow),
          revision: initial.revision,
          open: initial.open ?? [],
          saving: false,
          savedIndex: -1,
          message: "",
          error: ""
        }
      );
      const reload = react.useCallback(async () => {
        try {
          const loaded = await load();
          setState((previous) => ({
            ...previous,
            status: "ready",
            rows: loaded.hosts.map(hostRow),
            revision: loaded.revision,
            error: ""
          }));
        } catch (error) {
          setState((previous) => ({
            ...previous,
            status: "error",
            error: error instanceof Error ? error.message : String(error)
          }));
        }
      }, [load]);
      react.useEffect(() => {
        void reload();
      }, [reload]);
      const actions = {
        edit: (index, field, value) => setState((previous) => ({
          ...previous,
          rows: previous.rows.map((row, position) => position === index ? { ...row, [field]: value } : row),
          savedIndex: -1,
          message: ""
        })),
        toggle: (index) => setState((previous) => ({
          ...previous,
          open: previous.open.includes(index) ? previous.open.filter((entry) => entry !== index) : [...previous.open, index]
        })),
        remove: async (index) => {
          setState((previous) => ({ ...previous, saving: true, message: "", error: "" }));
          try {
            const rows = state.rows.filter((_, position) => position !== index).map(toStoredHost);
            await save(rows, state.revision);
            setState((previous) => ({
              ...previous,
              saving: false,
              open: previous.open.filter((entry) => entry !== index).map((entry) => entry > index ? entry - 1 : entry),
              message: "\u5DF2\u5220\u9664"
            }));
            await reload();
          } catch (error) {
            setState((previous) => ({
              ...previous,
              saving: false,
              error: error instanceof Error ? error.message : String(error)
            }));
          }
        },
        save: async (index) => {
          setState((previous) => ({ ...previous, saving: true, message: "", error: "" }));
          try {
            const rows = state.rows.map(toStoredHost);
            await save(rows, state.revision);
            setState((previous) => ({ ...previous, saving: false, savedIndex: index, message: "\u5DF2\u4FDD\u5B58\uFF0C\u914D\u7F6E\u5DF2\u751F\u6548" }));
            await reload();
          } catch (error) {
            setState((previous) => ({
              ...previous,
              saving: false,
              error: error instanceof Error ? error.message : String(error)
            }));
          }
        }
      };
      if (state.status === "loading") {
        return jsx2("div", { className: "dssRoot", children: jsx2("p", { className: "dssHint", children: "\u8BFB\u53D6\u914D\u7F6E\u2026" }) });
      }
      if (state.status === "error") {
        return jsx2("div", {
          className: "dssRoot",
          children: jsx2("p", { className: "dssError", children: `\u8BFB\u53D6\u5931\u8D25\uFF1A${state.error}` })
        });
      }
      return jsxs2("div", {
        className: "dssRoot",
        children: [
          jsxs2("div", {
            className: "dssSet",
            children: [
              jsxs2("div", {
                className: "dssSetHead",
                children: [
                  jsx2("h2", { className: "dssSetTitle", children: "SSH \u4E3B\u673A" }),
                  jsx2("p", {
                    className: "dssSetIntro",
                    children: "\u6A21\u578B\u53EA\u80FD\u8FDE\u63A5\u8FD9\u91CC\u5217\u51FA\u7684\u4E3B\u673A\uFF0C\u6309\u522B\u540D\u8C03\u7528\u3002\u6539\u5B8C\u70B9\u300C\u4FDD\u5B58\u8FD9\u53F0\u4E3B\u673A\u300D\u5373\u751F\u6548\uFF0C\u65E0\u9700\u91CD\u542F\uFF1B\u4E5F\u53EF\u4EE5\u76F4\u63A5\u7F16\u8F91 profile \u7684 cordis.patch.yml\uFF0C\u4E24\u5904\u662F\u540C\u4E00\u4EFD\u914D\u7F6E\u3002"
                  })
                ]
              }),
              state.rows.length === 0 ? jsxs2("div", {
                className: "dssEmpty",
                children: [
                  jsx2("p", { className: "dssEmptyTitle", children: "\u8FD8\u6CA1\u6709\u4E3B\u673A" }),
                  jsx2("p", { className: "dssHint", children: "\u70B9\u4E0B\u9762\u300C\u6DFB\u52A0\u4E3B\u673A\u300D\u586B\u5199\u522B\u540D\u3001\u5730\u5740\u4E0E\u8BA4\u8BC1\u65B9\u5F0F\uFF0C\u4FDD\u5B58\u540E\u5373\u53EF\u7528 ssh_exec \u8C03\u7528\u3002" }),
                  jsx2(Button, {
                    jsx: jsx2,
                    variant: "primary",
                    onClick: () => setState((previous) => ({
                      ...previous,
                      rows: [...previous.rows, emptyHost()],
                      open: [...previous.open, previous.rows.length]
                    })),
                    children: "\u6DFB\u52A0\u4E3B\u673A"
                  })
                ]
              }) : jsxs2("ul", {
                className: "dssSetList",
                children: state.rows.map(
                  (row, index) => jsx2(HostCard, { jsxs: jsxs2, row, index, state, actions }, index)
                )
              }),
              state.rows.length > 0 ? jsx2(Button, {
                jsx: jsx2,
                onClick: () => setState((previous) => ({
                  ...previous,
                  rows: [...previous.rows, emptyHost()],
                  open: [...previous.open, previous.rows.length]
                })),
                children: "\u6DFB\u52A0\u4E3B\u673A"
              }) : null,
              state.error === "" ? null : jsx2("p", { className: "dssError", children: state.error })
            ]
          })
        ]
      });
    };
  }
  function toStoredHost(row) {
    const stored = {};
    for (const field of HOST_FIELDS) {
      const value = row[field];
      if (value === "" || value === void 0) continue;
      stored[field] = field === "port" ? Number(value) : value;
    }
    return stored;
  }

  // src/client/panel/rows.js
  var MAX_ROWS = 800;
  var MAX_CHARS = 2e5;
  var MAX_LINE_CHARS = 2e3;
  var MAX_LINES_PER_EVENT = 200;
  function clockOf(at) {
    const date = new Date(at);
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}:${String(date.getSeconds()).padStart(2, "0")}`;
  }
  function lineRow(text, kind, host) {
    const shown = text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)}\u2026` : text;
    return { time: "", host: host ?? "", text: shown, kind };
  }
  function splitLines(text, carry = "") {
    const parts = `${carry}${text}`.split("\n");
    const nextCarry = parts.pop() ?? "";
    return { lines: parts.map((line) => line.replace(/\r$/, "")), carry: nextCarry.replace(/\r/g, "") };
  }
  function rowsOf(event) {
    const time = clockOf(event.at);
    const host = String(event.host ?? "remote");
    if (event.kind === "start") {
      const tool = String(event.tool ?? "");
      const verb = tool === "ssh_upload" ? "scp \u25B8 " : tool === "ssh_download" ? "scp \u25C2 " : "";
      return [{ time, host, text: `$ ${verb}${String(event.detail ?? "")}`, kind: "cmd" }];
    }
    if (event.kind === "end") {
      const ok = event.failed !== true && event.exitCode === 0;
      const status = event.failed === true ? "failed" : `exit ${event.exitCode}${event.timedOut === true ? " (timeout)" : ""}`;
      const rows = [{ time, host, text: `\u21B3 ${status} \xB7 ${event.durationMs}ms`, kind: "exit", ok }];
      if (event.truncated === true) {
        rows.push({ time: "", host, text: "\u6CE8\u610F\uFF1A\u8F93\u51FA\u8D85\u8FC7\u4E0A\u9650\uFF0C\u5DE5\u5177\u7ED3\u679C\u4E2D\u5DF2\u622A\u65AD", kind: "note" });
      }
      if (typeof event.signal === "string" && event.signal !== "") {
        rows.push({ time: "", host, text: `\u4FE1\u53F7\uFF1A${event.signal}`, kind: "note" });
      }
      const text = typeof event.text === "string" ? event.text : "";
      if (text !== "") {
        const lines = text.split("\n");
        for (const line of lines.slice(0, 20)) rows.push(lineRow(line, "err", host));
        if (lines.length > 20) {
          rows.push({ time: "", host, text: `\u2026 stderr \u53E6\u6709 ${lines.length - 20} \u884C\u672A\u663E\u793A\uFF0C\u5B8C\u6574\u5185\u5BB9\u5728\u5DE5\u5177\u7ED3\u679C\u91CC`, kind: "note" });
        }
      }
      return rows;
    }
    return [];
  }
  function alignRows(rows) {
    let host = "";
    return rows.map((row) => {
      if (row.host !== "") host = row.host;
      const lead = row.kind === "cmd" || row.kind === "exit";
      return {
        ...row,
        clock: row.time,
        lead,
        gutterHost: lead ? row.host : "",
        hostOf: host
      };
    });
  }
  function createRowReader() {
    const carries = /* @__PURE__ */ new Map();
    return {
      /**
       * @param events - events in the order they arrived.
       * @returns the rows those events add, oldest first.
       */
      read(events) {
        const added = [];
        for (const event of events) {
          if (event.kind === "chunk") {
            const key = `${event.call ?? ""}\0${event.stream ?? "out"}`;
            const { lines, carry } = splitLines(String(event.text ?? ""), carries.get(key) ?? "");
            carries.set(key, carry);
            const kind = event.stream === "stderr" ? "err" : "out";
            const shown = lines.slice(0, MAX_LINES_PER_EVENT);
            for (const line of shown) added.push(lineRow(line, kind, event.host));
            if (lines.length > shown.length) {
              added.push({
                time: "",
                host: String(event.host ?? ""),
                text: `\u2026\uFF08\u6B64\u6BB5\u8FD8\u6709 ${lines.length - shown.length} \u884C\u672A\u663E\u793A\uFF09`,
                kind: "note"
              });
            }
            continue;
          }
          if (event.kind === "end") {
            for (const [key, carry] of carries) {
              if (carry === "" || !key.startsWith(`${event.call ?? ""}\0`)) continue;
              added.push(lineRow(carry, "out", event.host));
              carries.delete(key);
            }
          }
          added.push(...rowsOf(event));
        }
        return added;
      }
    };
  }
  function trimRows(rows) {
    let total = 0;
    let keep = 0;
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      total += rows[index].text.length;
      if (keep > 0 && total > MAX_CHARS) break;
      keep += 1;
      if (keep >= MAX_ROWS) break;
    }
    return keep >= rows.length ? rows : rows.slice(rows.length - keep);
  }
  function isNewer(seen, event) {
    if (typeof event.at !== "number") return true;
    return event.at >= seen.at;
  }
  function highlightSegments(text, needle) {
    if (needle === "") return [{ text, hit: false }];
    const target = needle.toLowerCase();
    const lower = text.toLowerCase();
    const parts = [];
    let from = 0;
    for (; ; ) {
      const at = lower.indexOf(target, from);
      if (at < 0) break;
      if (at > from) parts.push({ text: text.slice(from, at), hit: false });
      parts.push({ text: text.slice(at, at + target.length), hit: true });
      from = at + target.length;
    }
    if (parts.length === 0) return [{ text, hit: false }];
    if (from < text.length) parts.push({ text: text.slice(from), hit: false });
    return parts;
  }

  // src/client/panel/page.js
  var BATCH_MS = 100;
  var FOLLOW_SLACK_PX = 24;
  function createTerminalPage(jsx2, jsxs2, react) {
    return function SshTerminal(props) {
      const [rows, setRows] = react.useState(
        props.events === void 0 ? [] : trimRows(props.events.flatMap(rowsOf))
      );
      const [state, setState] = react.useState(props.events === void 0 ? "connecting" : "live");
      const [filter, setFilter] = react.useState("");
      const [query, setQuery] = react.useState("");
      const [follow, setFollow] = react.useState(true);
      const [fresh, setFresh] = react.useState(0);
      const [seen, setSeen] = react.useState(0);
      const [clearedAt, setClearedAt] = react.useState(0);
      const [copied, setCopied] = react.useState("");
      const bodyRef = react.useRef(null);
      const lastSeenRef = react.useRef({ at: 0 });
      const clearedRef = react.useRef(0);
      react.useEffect(() => {
        clearedRef.current = clearedAt;
      }, [clearedAt]);
      react.useEffect(() => {
        if (typeof EventSource === "undefined") {
          setState("unsupported");
          return void 0;
        }
        const gathered = [];
        const reader = createRowReader();
        let timer = 0;
        const flush = () => {
          timer = 0;
          if (gathered.length === 0) return;
          const events = gathered.splice(0, gathered.length);
          const added = reader.read(events);
          if (added.length === 0) return;
          setRows((previous) => trimRows(previous.concat(added)));
          setSeen((count) => count + added.length);
          setFresh((count) => count + added.length);
        };
        const source = new EventSource("/plugins/dsh-ssh/live");
        source.onopen = () => setState("live");
        source.onerror = () => setState("closed");
        source.onmessage = (message) => {
          let event;
          try {
            event = JSON.parse(message.data);
          } catch {
            return;
          }
          if (!isNewer(lastSeenRef.current, event)) return;
          if (typeof event.at === "number") lastSeenRef.current = { at: event.at };
          if (clearedRef.current > 0 && typeof event.at === "number" && event.at <= clearedRef.current) return;
          gathered.push(event);
          if (timer === 0) timer = setTimeout(flush, BATCH_MS);
        };
        return () => {
          clearTimeout(timer);
          flush();
          source.close();
        };
      }, []);
      react.useEffect(() => {
        const body = bodyRef.current;
        if (body !== null && follow) body.scrollTop = body.scrollHeight;
      }, [rows, follow]);
      const onScroll = () => {
        const body = bodyRef.current;
        if (body === null) return;
        const atBottom = body.scrollHeight - body.scrollTop - body.clientHeight <= FOLLOW_SLACK_PX;
        setFollow(atBottom);
        if (atBottom) setFresh(0);
      };
      const allRows = alignRows(rows);
      const hosts = Array.from(new Set(allRows.map((row) => row.hostOf).filter(Boolean))).sort();
      const needle = query.trim().toLowerCase();
      const visible = allRows.filter((row) => {
        if (filter !== "" && row.hostOf !== filter) return false;
        if (needle !== "" && !row.text.toLowerCase().includes(needle)) return false;
        return true;
      });
      const failures = visible.filter((row) => row.kind === "exit" && row.ok === false).length;
      const matches = needle === "" ? 0 : visible.reduce((count, row) => count + highlightSegments(row.text, needle).filter((part) => part.hit).length, 0);
      const copyAll = () => {
        const text = visible.map((row) => [row.clock, row.lead ? row.gutterHost : "", row.text].filter((part) => part !== "").join("  ")).join("\n");
        const done = navigator.clipboard?.writeText(text);
        if (done === void 0) {
          setCopied("\u590D\u5236\u5931\u8D25");
          return;
        }
        done.then(
          () => setCopied(`\u5DF2\u590D\u5236 ${visible.length} \u884C`),
          () => setCopied("\u590D\u5236\u5931\u8D25")
        );
      };
      const clear = () => {
        setRows([]);
        setSeen(0);
        setFresh(0);
        setClearedAt(Date.now());
      };
      const resetFilters = () => {
        setFilter("");
        setQuery("");
      };
      const emptyText = rows.length > 0 ? "\u6CA1\u6709\u7B26\u5408\u5F53\u524D\u7B5B\u9009\u6761\u4EF6\u7684\u884C\u3002" : clearedAt > 0 ? "\u5DF2\u6E05\u7A7A\u89C6\u56FE\u3002\u6700\u8FD1\u7684\u6D3B\u52A8\u4ECD\u4FDD\u7559\u5728\u670D\u52A1\u7AEF\uFF0C\u5237\u65B0\u9875\u9762\u540E\u4F1A\u91CD\u65B0\u663E\u793A\u3002" : "\u7B49\u5F85 SSH \u6D3B\u52A8\u2026\n\u6A21\u578B\u8C03\u7528 ssh_exec / ssh_upload / ssh_download \u65F6\uFF0C\u8FD9\u91CC\u4F1A\u50CF\u771F\u5B9E\u7EC8\u7AEF\u4E00\u6837\u9010\u884C\u663E\u793A\u547D\u4EE4\u4E0E\u8F93\u51FA\u3002";
      return jsxs2("section", {
        className: "dssTerm",
        children: [
          jsxs2("header", {
            className: "dssTermBar",
            children: [
              jsx2("span", { className: "dssDot", "data-state": state, "aria-hidden": "true" }),
              jsx2("span", {
                className: "dssTermCount",
                role: "status",
                children: state === "live" ? "\u5B9E\u65F6" : state === "closed" ? "\u5DF2\u65AD\u5F00\uFF0C\u6D4F\u89C8\u5668\u4F1A\u81EA\u52A8\u91CD\u8FDE" : state === "unsupported" ? "\u6B64\u6D4F\u89C8\u5668\u4E0D\u652F\u6301\u5B9E\u65F6\u6D41" : "\u8FDE\u63A5\u4E2D\u2026"
              }),
              jsx2("span", { className: "dssTermCount", children: `\xB7 ${visible.length} \u884C` }),
              needle === "" ? null : jsx2("span", { className: "dssTermCount", children: `\xB7 ${matches} \u5904\u5339\u914D` }),
              failures > 0 ? jsx2("span", { className: "dssTermCount", children: `\xB7 ${failures} \u6761\u5931\u8D25` }) : null,
              copied !== "" ? jsx2("span", { className: "dssTermCount", role: "status", children: `\xB7 ${copied}` }) : null,
              jsxs2("div", {
                className: "dssTermTools",
                children: [
                  jsx2("select", {
                    className: "dssInput",
                    style: { width: "auto" },
                    value: filter,
                    disabled: hosts.length === 0,
                    "aria-label": "\u6309\u4E3B\u673A\u7B5B\u9009",
                    onChange: (event) => setFilter(event.target.value),
                    children: [
                      jsx2("option", { value: "", children: "\u5168\u90E8\u4E3B\u673A" }),
                      ...hosts.map((host) => jsx2("option", { value: host, children: host }, host))
                    ]
                  }),
                  jsx2("input", {
                    className: "dssInput",
                    style: { width: "140px" },
                    type: "search",
                    value: query,
                    placeholder: "\u641C\u7D22\u8F93\u51FA",
                    "aria-label": "\u641C\u7D22\u7EC8\u7AEF\u8F93\u51FA",
                    onChange: (event) => setQuery(event.target.value)
                  }),
                  jsx2("button", {
                    type: "button",
                    className: "dssBtn",
                    "aria-pressed": follow ? "true" : "false",
                    onClick: () => {
                      setFollow(true);
                      setFresh(0);
                      const body = bodyRef.current;
                      if (body !== null) body.scrollTop = body.scrollHeight;
                    },
                    children: "\u8DDF\u968F\u6700\u65B0"
                  }),
                  jsx2("button", {
                    type: "button",
                    className: "dssBtn",
                    disabled: visible.length === 0,
                    onClick: copyAll,
                    children: "\u590D\u5236"
                  }),
                  jsx2("button", {
                    type: "button",
                    className: "dssBtn",
                    disabled: rows.length === 0,
                    onClick: clear,
                    children: "\u6E05\u7A7A\u89C6\u56FE"
                  })
                ]
              })
            ]
          }),
          !follow && fresh > 0 ? jsx2("button", {
            type: "button",
            className: "dssJump",
            onClick: () => {
              setFollow(true);
              setFresh(0);
              const body = bodyRef.current;
              if (body !== null) body.scrollTop = body.scrollHeight;
            },
            children: `\u2193 ${fresh} \u884C\u65B0\u5185\u5BB9`
          }) : null,
          jsx2("div", {
            className: "dssTermBody",
            ref: bodyRef,
            tabIndex: 0,
            role: "region",
            "aria-label": "\u7EC8\u7AEF\u8F93\u51FA",
            onScroll,
            children: [
              // The view keeps a bounded scrollback, so it says where it begins
              // rather than pretending the first visible line is the first line.
              seen > rows.length ? jsx2("p", { className: "dssDropped", key: "dropped", children: `\u2026 \u66F4\u65E9\u7684 ${seen - rows.length} \u884C\u5DF2\u6EDA\u51FA\u89C6\u56FE` }) : null,
              visible.length === 0 ? jsxs2("div", {
                className: "dssTermEmpty",
                key: "empty",
                children: [
                  jsx2("p", { className: "dssTermEmptyText", children: emptyText }),
                  rows.length > 0 ? jsx2("button", {
                    type: "button",
                    className: "dssBtn",
                    onClick: resetFilters,
                    children: "\u6E05\u9664\u7B5B\u9009\u6761\u4EF6"
                  }) : null
                ]
              }) : visible.map(
                (row, index) => jsx2(
                  "p",
                  {
                    className: "dssLine",
                    key: index,
                    children: [
                      jsx2("span", { className: "dssTime", children: row.clock }),
                      jsxs2("span", {
                        className: "dssBody",
                        children: [
                          row.lead && row.gutterHost !== "" ? jsx2("span", { className: "dssTermHost", title: row.gutterHost, children: row.gutterHost }) : null,
                          jsx2("span", {
                            className: row.kind === "cmd" ? "dssCmd" : row.kind === "err" ? "dssErr" : row.kind === "exit" ? "dssExit" : row.kind === "note" ? "dssNote" : "dssOut",
                            "data-ok": row.kind === "exit" ? String(row.ok !== false) : void 0,
                            children: needle === "" ? row.text : highlightSegments(row.text, needle).map(
                              (part, at) => part.hit ? jsx2("mark", { className: "dssMark", children: part.text }, at) : part.text
                            )
                          })
                        ]
                      })
                    ]
                  }
                )
              )
            ]
          })
        ]
      });
    };
  }

  // src/client/entry.js
  function install(react) {
    setJsxFactory(jsx);
    const TYPE_ID = "dsh-ssh";
    const KIND = "ssh-live";
    const tagId = "dsh-ssh/ui.css";
    if (typeof document !== "undefined" && document.querySelector(`style[data-plugin-css="${tagId}"]`) === null) {
      const tag = document.createElement("style");
      tag.dataset.plugin = "dsh-ssh";
      tag.dataset.pluginCss = tagId;
      tag.textContent = CSS;
      document.head.appendChild(tag);
    }
    const SshHostsSettings = createSettingsPage(jsx, jsxs, react);
    const SshTerminal = createTerminalPage(jsx, jsxs, react);
    function SshTerminalTitle() {
      return jsx("span", { children: "SSH \u7EC8\u7AEF" });
    }
    function GuideIcon() {
      return jsx("svg", {
        width: 16,
        height: 16,
        viewBox: "0 0 16 16",
        fill: "none",
        "aria-hidden": "true",
        children: [
          jsx("rect", { key: "rect", x: 1.2, y: 2.2, width: 13.6, height: 11.6, rx: 3, stroke: "currentColor", strokeWidth: 1.2 }),
          jsx("path", { key: "prompt", d: "M4.6 6.2 6.6 8l-2 1.8", stroke: "currentColor", strokeWidth: 1.2, strokeLinecap: "round", strokeLinejoin: "round" }),
          jsx("path", { key: "line", d: "M8.4 10h3", stroke: "currentColor", strokeWidth: 1.2, strokeLinecap: "round" })
        ]
      });
    }
    function pickNamespace(view) {
      const rows = view?.namespaces ?? [];
      return rows.find((row) => row.ns === "dsh-ssh") ?? rows.find((row) => typeof row.ns === "string" && row.ns.endsWith("dsh-ssh")) ?? void 0;
    }
    function apply(ctx) {
      const describeRow = async () => {
        const response = await ctx.remote.settings.describe();
        if (response?.ok !== true) throw new Error(response?.error?.message ?? "\u8BFB\u53D6\u8BBE\u7F6E\u5931\u8D25");
        const row = pickNamespace(response.value);
        if (row === void 0) throw new Error("\u6CA1\u6709\u627E\u5230 dsh-ssh \u7684\u914D\u7F6E\u9879\uFF08\u63D2\u4EF6\u53EF\u80FD\u672A\u751F\u6548\uFF09");
        return row;
      };
      const load = async () => {
        const row = await describeRow();
        return {
          hosts: Array.isArray(row.value?.hosts) ? row.value.hosts : [],
          revision: row.revision,
          writable: row.applies === "live"
        };
      };
      const save = async (hosts, revision) => {
        const row = await describeRow();
        const written = await ctx.remote.settings.update(row.ns, { hosts }, revision ?? row.revision);
        if (written?.ok !== true) throw new Error(written?.error?.message ?? "\u4FDD\u5B58\u5931\u8D25");
      };
      ctx.effect(
        () => ctx.slots.inject(
          "settings.section",
          () => ctx.slots.register(
            {
              name: "settings.section",
              id: "ssh-hosts",
              order: 30,
              label: () => "SSH \u4E3B\u673A",
              locale: "settings.ssh-hosts",
              inject: () => ({ load, save })
            },
            SshHostsSettings
          )
        ),
        "dsh-ssh.settings-page"
      );
      ctx.effect(
        () => ctx.sidebarRightTabs.register({
          id: TYPE_ID,
          kind: KIND,
          multiple: false,
          title: () => "SSH \u7EC8\u7AEF",
          guide: [
            {
              id: "ssh-live",
              order: 30,
              title: () => "SSH \u7EC8\u7AEF",
              description: () => "\u5B9E\u65F6\u67E5\u770B\u6A21\u578B\u5728\u8FDC\u7A0B\u4E3B\u673A\u4E0A\u6267\u884C\u7684\u547D\u4EE4\u4E0E\u8F93\u51FA",
              icon: GuideIcon
            }
          ]
        }),
        "dsh-ssh.tab-kind"
      );
      for (const key of [TYPE_ID, KIND]) {
        ctx.effect(
          () => ctx.slots.inject(
            "sidebar.right.pane.tab",
            () => ctx.slots.register({ name: "sidebar.right.pane.tab", key }, SshTerminal)
          ),
          `dsh-ssh.tab-body.${key}`
        );
        ctx.effect(
          () => ctx.slots.inject(
            "sidebar.right.pane.tab.title",
            () => ctx.slots.register({ name: "sidebar.right.pane.tab.title", key }, SshTerminalTitle)
          ),
          `dsh-ssh.tab-title.${key}`
        );
      }
    }
    return {
      apply,
      inject: ["slots", "remote", "remote.settings", "sidebarRight", "sidebarRightTabs"],
      // The page components, exposed so a render harness can mount them.
      pages: { SshHostsSettings, SshTerminal }
    };
  }
  return __toCommonJS(entry_exports);
})();

    const plugin = __dshSshClient.install(react)
    exports.apply = plugin.apply
    exports.inject = plugin.inject
    // The page components, so a render harness can mount them on their own.
    exports.pages = plugin.pages
    return module.exports
  },
})
