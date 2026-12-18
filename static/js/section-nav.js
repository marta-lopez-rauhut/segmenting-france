(() => {
  const nav = document.querySelector(".section-nav");
  const links = Array.from(nav.querySelectorAll('a[href^="#"]'));
  const sections = links.map(link => document.getElementById(link.hash.slice(1)));
  let activeLink;

  function updateCurrentSection() {
    const readingLine = nav.getBoundingClientRect().bottom + 1;
    let currentIndex = sections.findLastIndex(section =>
      section.getBoundingClientRect().top <= readingLine
    );
    if (window.scrollY > 0 && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 1) {
      currentIndex = sections.length - 1;
    }

    const currentLink = links[currentIndex];
    if (currentLink === activeLink) return;
    activeLink?.removeAttribute("aria-current");
    currentLink?.setAttribute("aria-current", "location");
    activeLink = currentLink;
  }

  function updateNavHeight() {
    document.documentElement.style.setProperty("--section-nav-height", `${nav.getBoundingClientRect().height}px`);
    updateCurrentSection();
  }

  new ResizeObserver(updateNavHeight).observe(nav);
  window.addEventListener("scroll", updateCurrentSection, { passive: true });
  window.addEventListener("resize", updateCurrentSection);
  window.addEventListener("load", updateCurrentSection);
  updateNavHeight();
})();
