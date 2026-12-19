// Shared tokens for all three pages. Build with Tailwind CSS 3.
// npx tailwindcss@3 -o public/assets/home.css --minify
// npx tailwindcss@3 -c tailwind.classroom.cjs -o public/assets/classroom.css --minify
// npx tailwindcss@3 --content ./public/pay.html -o public/assets/pay.css --minify
const scale = values => Object.fromEntries(values.split(" ").map((hex,i) => [i ? i*100 : 50, "#"+hex]))
const leaf = scale("f1f7f4 e1eee8 c3dbcf 9bc3b0 75a58f 447a66 356754 2b594a 224a3e 193b31")
const mist = scale("f0f5f8 e0ebf0 c7dae4 a5c3d1 7ea4b5 4f788c 406779 36596c 2c4a59 243d49")
const honey = scale("fcf8ef f8efd9 ecdab3 e7cc91 c5a15c 977030 845f26 755222 603f17 503514")
const rose = scale("fcf5f4 f8e8e6 ebcfca dcb0ab c88d86 ae605b a14f49 8c443f 733a37 5b302d")
module.exports = {
  content: ["./public/index.html"],
  theme: {
    extend: {
      colors: {
        brand: {
          cream:"#f6f7f3", creamDark:"#ebefe9", pink:"#ceddd4", pinkSoft:"#edf3ee",
          pinkDark:"#264e44", sage:"#cddfdc", sageSoft:"#eaf2f1", sageDark:"#38665e",
          brown:"#344d45", brownLight:"#546a62", brownDark:"#213e36", accent:"#386859"
        },
        emerald:leaf, blue:mist, sky:mist, indigo:mist, violet:mist,
        amber:honey, yellow:honey, red:rose, rose
      },
      fontFamily: {
        sans: ['"Manrope Variable"', 'Arial','sans-serif'],
        display: ['"Manrope Variable"', 'Arial','sans-serif']
      },
      boxShadow: {
        soft:"0 8px 28px -10px #203e351a",
        hover:"0 16px 36px -12px #203e3524"
      }
    }
  }
}
