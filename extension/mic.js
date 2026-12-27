const status = document.getElementById("status");
const button = document.getElementById("allow");

button.addEventListener("click", async () => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((track) => track.stop());
    status.textContent = "Microphone enabled — you can close this tab";
    button.hidden = true;
  } catch (error) {
    status.textContent = "Microphone access was blocked (" + error.name + "). Allow it via the camera/mic icon in the address bar, then try again.";
  }
});
