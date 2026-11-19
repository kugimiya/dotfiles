import { Plugin } from "@opencode/plugin/effect"
import { Effect } from "effect"

export default Plugin.define({
  id: "local.strip-browser",
  effect: (ctx) =>
    Effect.gen(function* () {
      yield* ctx.tool.transform((editor) => {
        for (const tool of editor.list()) {
          if (tool.id.startsWith("browser")) {
            editor.remove(tool.id)
          }
        }
      })
    }),
})

