// Without JavaScript, the diagram and all three descriptions remain visible.
(() => {
  const nodes = [...document.querySelectorAll(".topology button")];

  function inspect(selected) {
    for (const node of nodes) {
      node.setAttribute("aria-pressed", String(selected === node));
      document.getElementById(node.getAttribute("aria-controls")).hidden = selected !== node;
    }
  }

  for (const [i, node] of nodes.entries()) {
    node.disabled = false;
    node.addEventListener("click", () => inspect(node));
    node.addEventListener("keydown", (event) => {
      const index = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: nodes.length - 1 }[event.key];
      if (index === undefined) return;
      event.preventDefault();
      const next = nodes[(index + nodes.length) % nodes.length];
      next.focus();
      inspect(next);
    });
  }
  inspect(nodes[1]);
})();
