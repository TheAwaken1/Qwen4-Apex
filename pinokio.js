module.exports = {
  version: "8.0.0",
  title: "Qwen4 Apex",
  description: "Qwen4-35B-A3B local chat, vision, and API for RTX GPUs with 12, 16, 24, or 32 GB of VRAM.",
  icon: "icon.png",
  menu: async (kernel, info) => {
    const actions = [
      ["Install", "install.js", "fa-plug"],
      ["Start", "start.js", "fa-power-off"],
      ["Update", "update.js", "fa-arrows-rotate"],
      ["Reset", "reset.js", "fa-broom"]
    ]
    const menuItem = ([text, href, icon], isDefault = false) => ({
      text, href, icon: `fa-solid ${icon}`, default: isDefault
    })
    const active = [actions[2], actions[0], actions[3], actions[1]].find(([, script]) => info.running(script))
    if (active?.[1] === "start.js") {
      const url = info.local("start.js")?.url
      const terminal = menuItem(["Terminal", "start.js", "fa-terminal"], !url)
      if (!url) return [terminal]
      return [
        menuItem(["Open Web UI", url, "fa-comments"], true),
        menuItem(["Dashboard", `${url}/dashboard`, "fa-chart-line"]),
        menuItem(["API Models", `${url}/v1/models`, "fa-code"]),
        terminal
      ]
    }
    if (active) return [menuItem(active, true)]
    if (!info.exists("app/data/installed")) return [menuItem(actions[0], true)]
    const gpuPresets = [["16", "rtx5080"], ["24", "rtx24gb"], ["32", "rtx32gb"]]
    return [menuItem(["Start (RTX 12 GB)", "start.js", "fa-power-off"], true),
      ...gpuPresets.map(([gb, profile]) => ({
        ...menuItem([`Start (RTX ${gb} GB)`, "start.js", "fa-bolt"]),
        params: { profile }
      })), menuItem(actions[2]), menuItem(actions[0]), {
      ...menuItem(actions[3]),
      confirm: "Remove the downloaded Qwen4 weights and llama.cpp runtime?"
    }]
  }
}
