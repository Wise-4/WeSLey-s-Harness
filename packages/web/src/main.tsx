import { createRoot } from "react-dom/client";
import "./styles/themes.css";
import "./styles/styles.css";
import { applyReading, applyTheme, readingPreferences, readTheme } from "./shared/themes.js";
import { App } from "./app/App.js";

applyTheme(readTheme());
applyReading(readingPreferences());
createRoot(document.getElementById("root")!).render(<App />);
