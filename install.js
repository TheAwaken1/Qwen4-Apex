module.exports = {
  requires: { bundle: "ai" },
  run: [{
    method: "shell.run",
    params: {
      path: "app",
      message: ["node setup.js"]
    }
  }]
}
