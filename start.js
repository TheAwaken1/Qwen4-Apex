module.exports = {
  daemon: true,
  run: [{
    method: "shell.run",
    params: {
      path: "app",
      conda: { skip: true },
      message: ["node server.js --port {{port}} --profile {{['rtx5080', 'rtx24gb', 'rtx32gb'].includes(args.profile) ? args.profile : 'rtx3060'}}"],
      on: [{
        event: "/(http:\\/\\/[0-9.:]+)/",
        done: true
      }]
    }
  }, {
    method: "local.set",
    params: { url: "{{input.event[1]}}" }
  }]
}
