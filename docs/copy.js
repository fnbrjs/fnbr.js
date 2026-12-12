const template = document.querySelector('#copy-control');

for (const container of document.querySelectorAll('[data-copy]')) {
  const code = container.closest('figure, .install').querySelector('code');
  const control = template.content.cloneNode(true);
  const button = control.querySelector('button');
  const feedback = control.querySelector('.feedback');
  let timer;

  button.title = 'Copy ' + container.dataset.copy;
  button.setAttribute('aria-label', button.title);
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(code.textContent);
      feedback.textContent = 'Copied!';
    } catch {
      window.getSelection().selectAllChildren(code);
      feedback.textContent = 'Selected — copy manually';
    }
    clearTimeout(timer);
    timer = setTimeout(() => { feedback.textContent = ''; }, 2500);
  });

  container.append(control);
}
