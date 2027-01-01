import { commands, data, definePlugin } from "@usine/desktop";
import * as ui from "@usine/desktop/ui";

/** @param {import("@usine/desktop").Worker} worker */
const state = ({ paused, used, capacity }) => {
  if (paused) return ui.pill("Paused", { tone: "waiting" });
  if (used >= capacity) return ui.pill("Full", { tone: "attention" });
  return ui.pill("Available", { tone: "good" });
};

const workers = () => {
  const overview = data.overview();
  if (!overview) return null;
  if (overview.workers.length === 0) return ui.empty("No workers");
  return ui.table({
    columns: [
      { title: "Worker", grow: 1, w: 160 },
      { title: "Slots in use", w: 104, align: "end" },
      { title: "State", w: 96 },
    ],
    rows: overview.workers.map((worker) => ({
      cells: [worker.name, `${worker.used} of ${worker.capacity}`, state(worker)],
      onPress: () => commands.run("worker.open", worker.name),
    })),
  });
};

export default definePlugin({
  slots: {
    overview: { card: workers },
  },
  pages: { all: workers },
});
