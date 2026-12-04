import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { Example } from "./app.tsx";

createRoot(document.getElementById("root")).render(createElement(Example));
