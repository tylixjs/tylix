// The Node channel server: "chat" relays every message to everyone.
export async function channels(server) {
  server.channel('chat', {
    onMessage(client, data) {
      server.broadcast('chat', data)
    },
  })
}
