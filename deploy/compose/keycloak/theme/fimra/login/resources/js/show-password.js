// "Show password" shows what is typed, which helps on a phone keyboard.
document.addEventListener('change', event => {
  const box = event.target.closest('[data-show-password]');
  if (!box) return;
  for (const id of box.dataset.showPassword.split(' ')) {
    const field = document.getElementById(id);
    if (field) field.type = box.checked ? 'text' : 'password';
  }
});
