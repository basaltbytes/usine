import { commands, definePlugin, toast } from "@usine/desktop";
import * as ui from "@usine/desktop/ui";

const name = "Hello";

export default definePlugin({
  commands: {
    greet: () => toast("Hello!"),
  },
  slots: {
    overview: {
      card: () =>
        ui.row({ align: "center", gap: 12 }, [
          ui.text(`Hello from ${name}`, { grow: 1 }),
          ui.button("Say hello", { onPress: () => commands.run("hello.greet") }),
        ]),
    },
    status_bar: {
      item: () => ({ text: name, command: "hello.greet" }),
    },
  },
});
