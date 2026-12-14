import { createRoot } from "react-dom/client";
import "./themes.css";
import "./styles.css";
import { applyReading, applyTheme, readingPreferences, readTheme } from "./themes.js";
import { App } from "./App.js";

applyTheme(readTheme());
applyReading(readingPreferences());
createRoot(document.getElementById("root")!).render(<App />);
