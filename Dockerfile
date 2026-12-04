FROM nginx:1.27-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY index.html player.js jellyfin.js style.css /usr/share/nginx/html/
COPY vendor/ /usr/share/nginx/html/vendor/
# Optional local videos: mount a folder at /media, then open /?src=/media/<file>.mp4
VOLUME /media
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO /dev/null http://127.0.0.1/ || exit 1
