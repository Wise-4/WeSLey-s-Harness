import { createRoot } from "react-dom/client";
import "./themes.css";
import "./styles.css";
import { applyTheme, readTheme } from "./themes.js";
import { App } from "./App.js";

applyTheme(readTheme());
createRoot(document.getElementById("root")!).render(<App />);
