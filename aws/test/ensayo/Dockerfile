FROM eclipse-temurin:21-jre-alpine
WORKDIR /app
COPY app.jar app.jar
ARG CARDS_NUMBER=0
ENV ERAS_CARDS_NUMBER=$CARDS_NUMBER
EXPOSE 8081
ENTRYPOINT ["java", "-jar", "app.jar"]
