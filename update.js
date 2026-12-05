module.exports = {
  run: [{
    method: "shell.run",
    params: { path: "app", conda: { skip: true }, message: "node update.js" }
  }, {
    method: "script.start",
    params: { uri: "install.js" }
  }]
}
