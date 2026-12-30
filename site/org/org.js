// Local examples only. A pointer can preview another principle without
// changing the one the reader selected with a click or the keyboard.
const theme = document.getElementById("theme");
theme.hidden = false;
theme.addEventListener("click", () => {
  const daylight = theme.getAttribute("aria-pressed") !== "true";
  document.documentElement.dataset.theme = daylight ? "daylight" : "navy";
  theme.setAttribute("aria-pressed", String(daylight));
  document.querySelector('meta[name="theme-color"]').content = getComputedStyle(document.documentElement)
    .getPropertyValue("--sky").trim();
});

const menu = document.getElementById("menu");
const sections = document.getElementById("sections");
menu.hidden = false;
const closeMenu = () => menu.setAttribute("aria-expanded", "false");
menu.addEventListener("click", () => {
  if (menu.getAttribute("aria-expanded") === "true") return closeMenu();
  menu.setAttribute("aria-expanded", "true");
  sections.querySelector("a").focus({ preventScroll: true });
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && menu.getAttribute("aria-expanded") === "true") {
    closeMenu();
    menu.focus();
  }
});
document.addEventListener("click", (event) => {
  if (!menu.contains(event.target)) closeMenu();
});
document.addEventListener("focusin", (event) => {
  if (!menu.contains(event.target) && !sections.contains(event.target)) closeMenu();
});

const signal = document.getElementById("signal");
const stars = [...document.querySelectorAll(".star")];
let selected = stars[0];
function illuminate(star) {
  for (const item of stars) item.classList.toggle("lit", item === star);
  if (signal.textContent !== star.dataset.example) signal.textContent = star.dataset.example;
}
stars.forEach((star, i) => {
  star.disabled = false;
  const select = () => {
    selected.setAttribute("aria-pressed", "false");
    selected = star;
    selected.setAttribute("aria-pressed", "true");
    illuminate(star);
  };
  star.addEventListener("click", select);
  star.addEventListener("focus", select);
  star.addEventListener("pointerenter", () => illuminate(star));
  star.addEventListener("pointerleave", () => illuminate(selected));
  star.addEventListener("keydown", (event) => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    const index = {
      ArrowRight: i + 1,
      ArrowDown: i + 1,
      ArrowLeft: i - 1,
      ArrowUp: i - 1,
      Home: 0,
      End: stars.length - 1,
    }[event.key];
    if (index === undefined) return;
    event.preventDefault();
    stars[(index + stars.length) % stars.length].focus();
  });
});
illuminate(selected);
