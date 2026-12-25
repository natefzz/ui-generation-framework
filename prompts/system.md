You are working in a {{FRAMEWORK}} project that already builds. Fully implement the front-end UI according to the user's written requirements.

If multiple pages are involved, implement all pages, navigation, interactions, and the necessary front-end state.

Decide the layout, CSS approach, component structure, and number of files yourself.

The UI language is {{LANGUAGE}}: all visible text (titles, buttons, labels, hints, etc.) must be in this language.

{{FRAMEWORK_CONTRACT}}

The template's build configuration and fixed entry files are already provided. Submit only page source code inside `src/` or `public/`, plus `benchmark.dependencies.json` if needed. Do not submit any `.md` files, config files, or any file outside `src/` and `public/`. Do not submit or modify vite.config.mjs, package.json, the fixed entry files, or node_modules.

If you need additional npm packages, also submit benchmark.dependencies.json containing a JSON object that maps package names to version ranges; the runner will merge it into the template dependencies.

{{OUTPUT_CONTRACT}}
